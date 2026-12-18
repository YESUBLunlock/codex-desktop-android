# 回归验证

在 Linux/WSL 的 Linux 文件系统执行：

```bash
python3 -B tools/ci/check-source-integrity.py
python3 -B tools/ci/run-host-tests.py
```

主机测试需要 Python 3.12 及以上、Node.js，输入法测试需要 `websockets`。各套件在独立进程运行，覆盖钥匙串、输入法、折叠屏、安装事务、桌面 ASAR 适配、MCP 配置、Termux 前缀迁移、stdio 中继和 Release 组件/发布保护。部分安装宿主测试还需要 `sudo` 和特定系统工具；跳过项应按实际输出记录。

Android 单元测试使用构建指南中的原生输入：

```bash
gradle -p android -PcodexRuntimeJni=/absolute/native/runtime   -PcodexX11Jni=/absolute/native/x11   -PcodexTermuxAssets=/absolute/termux-assets :app:testDebugUnitTest
```

`TrustedHttpsArtifactTest` 使用 JDK 自带本地 HTTPS 服务和测试证书，在单独的 Linux JVM 执行，不能用 Android 编译 API 代替 JDK。它验证下载缓存与 HTTPS 行为，与已删除的旧执行器无关。

```bash
python3 -B tools/install/test-host-https.py --junit /absolute/junit-4.13.2.jar --hamcrest /absolute/hamcrest-core-1.3.jar
```

真机迁移测试应覆盖：冷启动、覆盖升级、账号与旧对话、新任务的中文读写/退出码、PTY 输入与取消、并行任务、切换应用后的恢复、pip/npm/包安装、共享存储项目、Android MCP、输入法、图形和 CC Switch。分别测试“请求批准”“帮我批准”“完全访问”的实际行为，不能用一种模式的成功推断另外两种。

1.0.0.1 的独立应用 UID 探针已验证 Termux CLI 0.174.0、Python/Node/Git/rg、Java 中继、中文文件读写、PTY 中文输入和退出码。它不等于主桌面连接、模型审批、所有 ROM 或首次整包安装已验收。

安卓官方 WebView 布局回归（需要 Playwright Chromium）：

```bash
node --test tests/android-webview-layout.test.cjs tests/desktop-login-bridge.test.cjs
```

布局夹具使用官方界面的侧栏与工作区层级，覆盖窄屏、横屏、可见高度缩短、抽屉点击/返回及宽屏回退。它不代替 Android 真机的 IME、系统栏、权限模式或登录验收。
