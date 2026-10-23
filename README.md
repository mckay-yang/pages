# 耗电模式 v0.1.10

面向 Safari 的静态耗电页面。界面保留玻璃圆形开始／停止按钮、运行计时和版本号，背景为实时 ASCII 鲨鱼。目标是持续运行多种计算负载，实际功耗需在设备上测量。

点击开始启动负载并申请屏幕唤醒锁。停止、切后台或离开页面会终止负载并释放资源。回到前台只恢复鲨鱼动画，下一次开始重新计时。无需摄像头、麦克风、HDR、模型下载或服务端，不上传计算数据。

轻点按钮以外的水面，落点周围会泛起一圈水波。附近的小鱼向外散开，鲨鱼加速转弯，约 1.25 秒后恢复正常游动。待机和运行中都能触发。拖动、操作按钮或启用系统“减少动态效果”时不会触发。

## 代码入口

v0.1.8 将 HTML 内的长脚本拆为原生 JavaScript 模块。`docs/` 是 GitHub Pages 的发布目录，`docs/app/` 中的模块和样式直接维护，不需要打包器或 npm 安装。

| 文件 | 职责 |
| --- | --- |
| `docs/index.html` | 页面结构与版本 |
| `docs/app/main.js` | 组合各模块，绑定按钮、页面事件和诊断 |
| `docs/app/session.js` | 运行／停止／挂起、计时和统一停止边界 |
| `docs/app/workloads.js`、`workload-worker.js` | Worker 管理及 CPU、内存、加密、视频算法 |
| `docs/app/neural.js` | WebNN 初始化、计算和资源释放 |
| `docs/app/gpu.js`、`shaders.js` | GPU 队列、着色器与有限异常恢复 |
| `docs/app/wake-lock.js` | 唤醒锁申请、重试及迟到锁释放 |
| `docs/app/foreground.js`、`style.css` | 前景拖动、按钮与计时样式 |
| `src/ocean-controller.js` | 独立鲨鱼组件的生命周期与输入 |
| `vendor/ascii-sharks/` | 固定版本的上游源码及本地避让、涟漪和清屏改动 |

各模块持有自己的资源和取消序号。旧运行的异步结果只清理旧资源，不得停止或覆盖新运行。GPU 故障只重建 GPU，CPU、其他任务和计时持续运行。

## 负载

v0.1.10 在前台持续计算，按已完成的工作补充队列。移除了 CPU 的 64 个 Worker 上限、GPU 负载的两倍像素比上限和 WebGL2 对显示帧的依赖。保留在途任务数量限制，避免未完成的命令、视频帧和读回数据持续占用更多内存。

| 模块 | 计算内容 |
| --- | --- |
| CPU | 按浏览器报告的并发数启动三倍的计算 Worker，最少 4 个。执行 SIMD 整数、浮点、三角函数及 128×128 矩阵乘法。矩阵内核每次计算 4×8 个结果，不支持 Wasm SIMD 时使用 JavaScript |
| 内存 | 每 4 个逻辑核心配一个内存 Worker，向上取整。每个 Worker 复用两个 4 MiB 数组，持续复制、变换和计算 |
| GPU | 16 MiB 存储，每轮四次全量计算，每个元素循环 512 次，混合八组向量乘加与纹理采样。按设备像素比渲染至硬件尺寸上限，每像素做 192 步光线步进，每步做 16 次分形迭代 |
| 视频 | 本地合成 1080p H.264 视频，优先硬件编解码。编码到解码共用 8 个帧位置，每完成一帧即可补充 |
| 加密 | 四路独立处理 1 MiB 数据，每路并行执行 AES-256-GCM 和 SHA-256，每次加密使用独立 IV |
| WebNN | 支持时运行四层 512×512 矩阵乘法与 ReLU，使用两个独立的输出张量并行提交和读回 |

WebGPU 每批最多 262,144 个计算元素或 512×512 渲染像素，最多十六批在途，每四批检查完成并补充队列。设备丢失时立即重建一次，随后回退 WebGL2 或仅 CPU，再按 30、60、120 秒间隔最多尝试三次恢复 WebGPU。WebGL2 用同步对象跟踪两次在途绘制。停止时取消恢复。

网页不能读取真实 GPU 利用率或指定所有硬件单元。不支持的可选接口会在 `window.burnDiagnostics` 中标记。诊断还包括运行状态、时长、任务进度、GPU 恢复和唤醒状态。v0.1.9 增加 `lastStop`，记录停止事件、当时运行时长和时间，区分按钮停止、页面隐藏、离开和启动失败；后续页面事件保留最初的停止原因。`previousDocument` 读取同一标签页上一文档保存在 sessionStorage 的运行快照，便于排查未触发停止事件的页面重载；记录每秒覆盖一次，最多保留一条。

## 单独使用鲨鱼

复制 `docs/ocean.js` 即可使用，不依赖耗电模块、页面按钮或任何第三方运行库。

```html
<canvas id="ocean" style="width:100%;height:100vh"></canvas>
<script src="./ocean.js"></script>
<script>
  const ocean = new AsciiOcean(document.getElementById('ocean'));
  // ocean.stop();      暂停
  // ocean.start();     继续
  // ocean.resize();    容器尺寸改变后调用
  // ocean.destroy();   移除组件前释放事件与动画
</script>
```

可见时自动播放，隐藏或离开时暂停，遵循系统“减少动态效果”。设置 `ocean.fullSpeed = true` 或触发水波时，每次浏览器帧回调都重绘。页面在运行负载时自动开启，待机时恢复原刷新间隔。窗口变化或画布上下文恢复时保留鱼群和模拟时间。状态可读取 `ocean.status`，点击次数见 `ocean.diagnostics.splashes`。每帧直接重画底色和网格，避免缓存画布失效导致拖影。

## 构建与检查

只有修改 SIMD 内核或鲨鱼源码后需要重新生成对应文件。使用支持 `node:module.stripTypeScriptTypes` 的 Node.js，以及支持 wasm32／SIMD128 的 Clang。

```sh
node scripts/build-simd.cjs    # src/burn-simd.c → docs/app/simd.js
node scripts/build-ocean.cjs  # vendor + controller → docs/ocean.js
node tests/gpu-lifecycle.cjs
node tests/workloads.cjs
node tests/session-lifecycle.cjs
```

通过本地静态 HTTP 服务打开 `docs/index.html`，另打开 `tests/ocean-rendering.html` 执行真实 Canvas 像素和生命周期检查。主页面使用 ES 模块，应通过 HTTP／HTTPS 访问。

Node 回归覆盖 GPU 队列和恢复、异步初始化取消、Worker 调度和数值结果、加密、媒体反压、唤醒锁竞争、计时和拖动。浏览器测试检查独立鲨鱼、点击避让与恢复、清屏、上下文恢复、减少动态与销毁。本机检查不能替代 iPad 实机掉电测量。

## 状态边界

| 所有者 | 状态与事件 |
| --- | --- |
| `BurnSession` | `idle → running → idle`；隐藏或离开进入 `suspended`，回来进入 `idle` |
| `GpuWorkload` | `stopped → initializing → running`；故障或延迟升级进入 `recovering`，停止使所有旧回调失效 |
| `ScreenWakeLock` | 申请中／持有／等待重试／停止；迟到的锁直接释放 |
| Worker、WebNN | 初始化／运行／不可用／失败／停止；视频解码的 flush 阶段对编码反压 |
| `AsciiOcean` | 播放／暂停／减少动态／上下文丢失／销毁；销毁为终态 |
| `ForegroundMotion` | 按下／拖动／松手回位；拖动后的点击被拦截，键盘点击有效 |

保留上游的鱼群再生与鲨鱼捕食逻辑。轻点水面会在半径 240 个 CSS 像素内触发避让，最多保留四圈活动水波。

## 分支与版本

直接在 `main` 开发，GitHub Pages 从 `/docs` 发布，默认不创建其他分支。已定版的提交和标签固定保留；每个开发周期只维护一个滚动提交，通过 amend 覆盖并使用带明确预期提交 ID 的 `--force-with-lease` 推送。

当前周期从 `v0.1.1` 开始逐次递增，明确要求发布 `v0.2.0` 时才固定提交并打标签。页面迭代同步标题、页脚、资源 URL 版本参数和 README，纯文档修改不递增版本。操作细则见 [AGENTS.md](AGENTS.md)。

鲨鱼来源及本地改动见 [vendor/ascii-sharks/UPSTREAM.md](vendor/ascii-sharks/UPSTREAM.md)。
