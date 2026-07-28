# iHub Archive Tools

`ihub-plugin-archive-tools` 是一个 TypeScript/Vite 前端插件，用于在当前 WebView 内创建 ZIP、检查用户明确选择的 ZIP 条目，以及将勾选的条目解压成**逐项、明确点击下载**的结果。

## 本地处理与 ZIP 安全边界

- 创建 ZIP 时，仅接收此页面的文件选择器或拖入操作提供的 `File` 对象；不读取路径、目录、最近文件或剪贴板。
- 读取 ZIP 时，仅加载你明确选中的 `.zip` 文件；不上传、不请求网络、文件系统、Shell、原生二进制、进程、通知或全局快捷键权限。
- 结果只保留为当前 WebView 内存中的 object URL。创建 ZIP 和提取条目都不会自动下载；每一个下载按钮都需要用户再次点击。
- 创建限制：最多 50 个文件、单文件 20 MiB、总输入 100 MiB，生成 ZIP 最多 120 MiB。
- ZIP 读取与提取限制：压缩包最多 35 MiB、400 个中央目录条目、单条目声明解压后最多 32 MiB、总声明解压后最多 100 MiB、压缩率最多 120:1；ZIP64、多磁盘、加密和不支持的压缩方法会被拒绝。实际解压后的 Blob 大小还会再次核验。
- 条目名会在展示和下载前去除路径穿越与控制字符；插件不会向文件系统写入任何目录。

## 本地开发

```powershell
pnpm install
pnpm run check
pnpm run build
pnpm run verify
```

在 iHub 的“插件中心 → 开发者”中链接此目录。宿主只加载构建后的 `dist/`，不会因为链接目录或启动插件而执行包管理器脚本。

`pnpm run verify` 会生成固定内容和固定时间戳的安全 ZIP fixture，验证中央目录条目、JSZip 读取、选择性提取后的文本内容和 ZIP 边界检查，并在结束时清理临时文件。

## 发布状态

[`v0.1.0`](https://github.com/neko233-com/ihub-plugin-archive-tools/tree/v0.1.0)
是首个独立发布版本。iHub 官方目录固定其不可变 commit，并校验
`plugin.json` 与全部 `dist/` 入口资产的 SHA-256 后才提供安装。
