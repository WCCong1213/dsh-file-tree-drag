# dsh-file-tree-drag

把 DSH「工作区文件」面板里的文件 / 文件夹加入聊天输入框。两种入口：

1. **拖拽**：把文件 / 文件夹拖进输入框，松手插入。
2. **右键菜单**：在文件 / 文件夹上右键，选「添加到输入框」。

两种入口都插入一个**结构化文件引用**，输入框里直接显示为文件名小卡片（而不是一长串路径），底层仍是绝对路径，发给 AI 能读到真实文件（不上传、不复制）。

> v0.3.8 最终实现（源码实证 + 真机验证）：草稿里显示文件名卡片**只能**走官方 `conversation.input.for(scope).insertReference()`，它插入一个带 label=文件名的引用节点。用 `setDraft("@路径")` 或 `execCommand` 插的都是普通文字，草稿里必然显示完整路径，发送后才被解析成文件名——这正是旧版被吐槽的现象。ref 完全照抄 DSH 官方 `dsh-client-ui-reference` 的 source "reference"（`{source:"reference", ref:"@路径", label:文件名, appearance:"file", clipboardText:"@路径"}`），发送时由该 source 的 codec 还原成 `@路径`，AI 仍读到真实路径。当前会话 id 取 `sessions.list` 里 `running===true` 的会话（右键目标直接带 value.sessionId）；拿不到 scope 时遍历所有 running/已知会话兜底。

DSH 自带的工作区文件树只支持"点击打开预览"，官方文档明确列为已知限制（"只有列目录，没有拖拽"）。本插件在 DOM 层补上拖拽能力。

## 工作方式

DSH 文件树的每个条目在 DOM 里长这样：

```html
<li data-files-entry="file|directory|other" data-files-path="F:\...\某个文件.md">
```

插件用 `MutationObserver` 持续扫描，给这些行加 `draggable` 和 `dragstart`，把路径写进拖拽数据；松手时把路径插入到当前会话的输入框。

插入方式（按顺序降级，第一种为正常路径）：

1. **官方 `input.insertReference()`** ← 正常路径，草稿里直接显示文件名卡片；返回 `true` 才算成功（span 带 draftRev 做 CAS 校验）
2. `input.setDraft("@路径")` — 拿不到会话作用域时兜底，发出去是文件名引用，但草稿里显示路径
3. `document.execCommand("insertText")` 打在 Lexical 编辑器上 — 连输入服务都拿不到时的最后兜底
4. `textarea` 原生 value setter（其他 DSH 构建的兜底）

**光标落点优先级**：落点处的光标 → 输入框原有光标 → 草稿末尾。也就是说，你已经把光标停在某处时，拖入的路径不会把你踢到末尾。

> 为什么不用官方输入服务：本 build 的 `sessions` Client 服务没有"当前会话"取值接口（只有 `scope(id)` / `binding(id)`，都要先有 id），`conversation.input` 只能在会话作用域内拿到，而 window 级插件没有会话作用域。硬接会抛 `cannot get property "sessions" without inject`（0.1.0 就踩过这个坑），所以已删除该分支，避免误导性报错。

## 拖拽数据的两个通道

- 私有 MIME `application/x-dsh-file-tree-path`：给本插件自己识别
- `text/plain`：兜底，任何"接受文本拖放"的表面（搜索框、其他构建的输入框）都能原生落进去

页面里还暂存一份路径（`window` 私有变量），因为部分构建不会把自定义 MIME 传过拖拽数据存储。这份暂存带 **20 秒有效期**，且在 `pointerdown` 时清空——防止"拖了没落下"（源行被重新渲染，`dragend` 不触发）残留下来，把下一次从资源管理器拖文件（`dsh-drag-and-drop` 插件）劫持成"插入旧路径"。

## DOM 契约（升级必查）

插件依赖三个上游事实，**DSH 升级后任一变化都需要改插件**：

| 依赖项 | 当前值 | 变了会怎样 |
|---|---|---|
| 行选择器 | `[data-files-entry]` | 找不到行 → 拖不动（无报错） |
| 路径属性 | `data-files-path`（绝对路径） | 路径为空 → 拖了没反应 |
| 行嵌套 | 目录 `<li>` 包着子文件 `<li>`，两者都带属性 | 不带 `stopPropagation` 时外层目录行会覆盖内层文件行的路径（0.2.1 修：拖文件插进文件夹路径） |
| 输入框形态 | Lexical contenteditable（非 textarea） | 插入失败 → 草稿不变 |

`contract-miss` 报警只在"树里出现了 `li` / `[role=treeitem]` 这类行元素，但没有一个带 `data-files-entry`"时才发——空目录和加载中都不会误报（0.1.0 在加载瞬间误报过一次）。

## 诊断接口

宿主端注册了两个路由（端口随 DSH 实例变化，用 `check.mjs` 自动找）：

- `GET /file-tree-drag/alive` → `{ alive, lastPing, pingCount }`：客户端半边是否加载
- `GET /file-tree-drag/log` → 最近 50 条遥测：`boot`（客户端版本）、`drop`、`insert`（含落点来源）、`contract-miss`

## 升级后自检

```powershell
node check.mjs
```

输出会告诉你：插件是否加载、客户端版本、上一次拖放走了哪条插入路径、落点是"落点/光标/末尾"。刷新浏览器后 `boot` 里出现新版本号 = 新代码已生效。

## 维护备忘

- 本目录是**开发源**；profile 里的 `node_modules/dsh-file-tree-drag` 是 pnpm `file:` 拷贝，改完必须手动同步（pnpm install 不会检测源文件变化）：

```powershell
$d = "F:\2 工具\12-DeepSeek-Harness-插件\plugins\dsh-file-tree-drag-dev"
$p = "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\dsh-file-tree-drag"
Copy-Item "$d\lib\*.js" "$p\lib\" -Force
```

- 客户端半边改完刷新页面即可（`boot` 版本号可验证）；宿主半边（`lib/index.js` 路由）改动需要重启 DeepSeek Harness
- 撤销安装：从 profile 的 `package.json` 删除 `dsh-file-tree-drag` 依赖与 `bundles` 条目，`pnpm install`，重启
