# Piano Studio

面向 **iPad 传统钢琴练习** 的自托管单页 PWA 应用，无需 Apple 开发者账号（避免每年 99 美元订阅与 7 天侧载重签），部署在 **x86_64 飞牛（fnOS）NAS + Tailscale** 上即可开箱使用。

> 完整图文版盘点报告见：[docs/Piano_Studio_项目盘点与开发计划.docx](docs/Piano_Studio_项目盘点与开发计划.docx)

---

## 目录结构

```text
piano/
├── frontend/                  # React + TypeScript + Vite + PWA 单页演奏工作台
│   ├── src/
│   │   ├── core/              # 纯逻辑核心层（零 DOM/React 依赖，便于迁移 SwiftUI/Capacitor）
│   │   │   ├── scoreFollower.ts   # 12 维 Chroma + Onset 折扣前向 Viterbi / Online DTW 跟弹引擎
│   │   │   ├── systemDetector.ts  # 大谱表自动检测 v2（水平投影 + 5 线峰值 + 纵线桥接 + 离群过滤）
│   │   │   ├── visualProgress.ts  # L1/L2 进度、双谱行高联动扩展、智能半页切分与投影映射
│   │   │   ├── pageTurner.ts      # 单页 / 半页预翻（动态切分比例）/ 双页状态机 + 竖/横屏点击翻页判断
│   │   │   ├── keyboardControl.ts # 蓝牙 HID 翻页踏板 / 外接键盘动作映射与防抖
│   │   │   ├── offlineLogic.ts    # 离线缓存 URL 解析、曲库快照合并/检索、同步队列与批量多选逻辑
│   │   │   └── types.ts           # 领域模型、节拍器、冻结卡、三分拆备份任务与进度类型
│   │   ├── platform/          # 平台适配层（AudioWorklet 4x 降采样 FFT、节拍器调度、Wake Lock、离线存储）
│   │   │   ├── audio.ts           # 实时音频特征采集（AudioWorklet + AnalyserNode 回退）
│   │   │   ├── metronome.ts       # Web Audio Lookahead 智能节拍器（纯合成音色、预备拍转视觉、Tap 测速）
│   │   │   ├── offlineCache.ts    # CacheStorage 离线缓存管理与持久化存储申请
│   │   │   ├── offlineStore.ts    # localStorage 用户/曲库快照与离线补传队列
│   │   │   └── wakeLock.ts        # Screen Wake Lock 防熄屏
│   │   ├── api/               # REST API 客户端（含离线回退、XHR 上传与 ReadableStream 下载进度）
│   │   └── components/        # ScoreViewer、LibraryDrawer、PracticeStatsPanel、AdminBackupPanel、MetronomePopover 等
│   └── tests/                 # 核心算法 Node 单元测试（scoreFollower / systemDetector / offlineLogic / pageTurner / keyboardControl）
├── backend/                   # FastAPI + SQLite + JWT + 对齐特征包编译 & 布局持久化
│   ├── app/
│   │   ├── align_builder.py   # 纯 Python 标准库解析 .mid/.zip(多乐章)/.musicxml/.mxl/.json 并生成对齐包
│   │   ├── backup_manager.py  # 纯标准库三分拆备份（full/user_data/score_omr）、进度回调与异步 BackupTaskManager
│   │   ├── book_splitter.py   # 大型 PDF 曲集分析与拆书（书签/文本层版式启发式 + 懒加载 pypdf 切分）
│   │   ├── batch_importer.py  # 批量曲谱导入与识别（多文件/ZIP 中文解压/服务端目录扫描 + 同名对齐轨配对）
│   │   ├── omr_preprocess.py  # 教学双谱 OMR 预处理（去彩色批注/去水印/去黑边/隔离五线谱行）
│   │   ├── omr_engine.py      # 纯标准库 OMR 微服务 HTTP 适配器与 SerialJobQueue 串行任务队列
│   │   ├── importers/         # 外部曲谱导入（SSRF 防护 HTTP 客户端、Mutopia 搜索解析、JSON 去重注册表）
│   │   ├── auth.py            # bcrypt + PyJWT 认证与管理员权限校验
│   │   ├── models.py          # 用户、曲库、OMR 任务、演奏会话及节拍偏好/冻结卡新表
│   │   ├── schemas.py         # OpenAPI 请求/响应契约
│   │   ├── omr_worker.py      # 后台对齐特征包编译与 P2 OMR 串行自动识别流水线
│   │   └── main.py            # RESTful API 与文档 (/docs, /openapi.json)
│   └── tests/                 # 后端单元测试（含 backup_manager / streak_protection 等 70 用例）
├── omr-service/               # 可选 Homr OMR 独立识别容器（docker compose --profile omr 启用）
├── docs/                      # 项目盘点与开发计划 Word 文档
├── docker-compose.yml         # 飞牛 x64 一键部署（8088 HTTP + 9443 Caddy 局域网 HTTPS + 可选代理透传）
├── Caddyfile                  # 局域网自签 HTTPS（含 default_sni 适配 iPad IP 访问）
└── .env.example               # 环境变量模板（含可选 HTTP_PROXY / HTTPS_PROXY）
```

---

## 已实现功能盘点（截至曲库批量管理完成）

### 1. 阶段 1：单页整合工作台与账号曲库闭环
- **单页工作台**：曲库搜索、账号登录/注册、扫描版 PDF 上传导入、管理员面板与全屏乐谱演奏全部整合在同一页面（左侧抽屉 + 底部悬浮控制条），练琴时不跳转路由。
- **账号与权限**：原生 `bcrypt` + `PyJWT` 认证，首次启动自动创建管理员（可通过 `.env` 自定义）；支持 `admin` / `user` 角色与用户启停。
- **曲库分层**：支持「公共曲库 / 私有乐谱」、关键词/标签搜索、一键加入/移出「我的曲库」，持久化个人翻页模式与上次停留页码。
- **演奏视图与离线缓存**：基于 `pdfjs-dist` 渲染扫描版 PDF，支持**单页 / 半页预翻（推荐）/ 横屏双页**、左右边缘轻点翻页、Screen Wake Lock 防熄屏，以及 Workbox 自动缓存 PDF / `align-pack` / `layout`。

### 2. 双 HTTPS 部署（适配 iPad Safari 安全上下文）
- **Tailscale Serve（推荐，`8443` 端口）**：`https://<你的NAS名>.ts.net:8443`，免装证书，在家/外出均受 iPad 原生信任。
- **Caddy 内网 HTTPS（`9443` 端口）**：`https://<你的PIANO_LAN_IP>:9443`，内置 `default_sni` 适配纯 IP 访问，iPad 信任一次 `root.crt` 后无需开启 Tailscale。
- **原始 HTTP（`8088` 端口）**：保留用于调试/纯看谱（非安全上下文下浏览器禁用麦克风）。

### 3. 阶段 2：传统钢琴实时跟弹与对齐特征包
- **零新增依赖对齐特征包编译器**（`backend/app/align_builder.py`）：
  - 仅依赖 Python 3.12 标准库，支持标准 **MIDI**（Format 0/1/2、变速表、拍号表、CC 64 延音踏板建模与 GM 鼓轨过滤）、**多乐章 MIDI `.zip`**（自然排序串联 + 0.8s 乐章间隔 + 小节顺延）、**MusicXML / 压缩 `.mxl`**（多声部 `<backup>`/`<forward>`、和弦 `<chord/>`、延音线 `<tie>`、`<print new-page="yes"/>` 分页锚点）以及预置 **`.json`**。
  - 生成 80 ms 帧率 12 维 **L2 归一化谐波 Chroma + 起音包络 + 页码锚点**，保存为 `score_{id}.align.json`（兼容旧 `piano.db`，首次读取自动懒编译）。
- **实时音频 DSP**（`frontend/src/platform/audio.ts`）：
  - 自包含 `AudioWorklet`：5 抽头抗混叠低通滤波 + 4x 降采样 + 2048 点 FFT + 慢速底噪估计 + CLP 对数压缩 + 半波整流 Spectral Flux 起音检测，含高分辨率 `AnalyserNode`（`fftSize=16384`）自动回退与 1.2s 静默看门狗。
  - 针对 iPad 多麦阵列低原始电平优化：开启 `autoGainControl` + 软件前置 `GainNode`（iPad 自动 `6x` 基线：`标准 6x / 高灵 12x / 抗噪 3x`），底栏实时显示引擎标记（`W`/`A`）与 RMS 电平。
- **DTW 跟弹对齐引擎**（`frontend/src/core/scoreFollower.ts`）：
  - 因果窗口折扣前向 Viterbi / Online DTW，防反复主题跨页误跳，适配 0.35x~2.5x 变速。
  - 内置静音门限、**延音踏板衰减冻结保护**、局部失配恢复窗口、以及 **1/2 房子小幅跳过容错**（`4..40` 帧局部带惩罚跳转）。
  - 双页模式按双页跨度计算进度，避免左页结束提前翻页；无对齐轨时自动回退至音量估算模式。
- **工作台控制**：顶部胶囊显示 `DTW 精准跟弹` / `音量估算`、小节 `M/Total`、置信度指示灯与延音保持状态；底部横屏自适应（`100dvh` + `safe-area-inset-*` + 居中换行）支持灵敏度切换（`标准 / 高灵 / 抗噪`）；曲库卡片支持一键**绑定/更新对齐轨**。

### 4. L1 + L2 谱面演奏进度可视化
- **L1 边缘进度轨**：乐谱右侧垂直进度条，标出 **68% 半页预翻刻度** 与 **92% 自动翻页刻度**，颜色随置信度与延音状态动态变化，半页模式下高亮焦点半页。
- **L2 大谱表自动检测 v2**（`frontend/src/core/systemDetector.ts`）：800px 后台逐页扫描，使用水平投影 + **5 线周期性峰检查** + 纵线桥接 + 四分位左侧校验 + 离群高度过滤，彻底剔除居中标题、作曲家与底部版权边框；配合 `layout_version=2` 自动失效并刷新飞牛上的旧缓存。
- **叠加层与校准**：`ResizeObserver` 紧贴 `<canvas>` 渲染 `mix-blend-multiply` 行高亮带、带 `M{小节}` 标签的平滑竖线游标与下一行入口预提示；底部支持一键 **`光标:五线` / `光标:双谱` / `光标:关`** 循环切换；`页码校准` 弹窗支持页级与**行级微调（K行）**并持久化至 NAS。

### 5. P1：外部曲谱与对齐轨下载自动入库
- **零新增依赖**：仅复用 Python 标准库与已有 `pypdf`（懒加载合并多 PDF 压缩包），无需修改 `backend/requirements.txt` 或现有 `piano.db` 表结构。
- **Mutopia 公有领域搜索与配对拉取**：在左侧抽屉「导入」Tab 切换到「Mutopia 曲库」，支持关键词检索、快捷芯片（`Elise` / `BWV 846` / `Chopin` / `Moonlight`）、显示 `含 MIDI` / `MIDI 压缩包` / `仅 PDF` 与 `已入库` 状态，一键配对拉取 A4 PDF + MIDI（支持如《月光奏鸣曲》多乐章 `*-mids.zip`）。
- **直链 URL 下载入库**：支持传入 PDF 直链（或 PDF `.zip`）与可选对齐轨直链（`.mid` / `.midi` / `.musicxml` / `.xml` / `.mxl` / `.json` / MIDI `.zip`），自动校验文件头魔数、编译 `align.json` 并入库。
- **飞牛生产级防护**：支持可选 `HTTP_PROXY` / `HTTPS_PROXY`（可在 `.env` 配置并经 `docker-compose.yml` 透传），严格 SSRF 防护（拦截私网/回环/链路本地/CGNAT 地址并校验每次重定向），流式大小限制（PDF 50 MB / 对齐轨 10 MB），以及原子 JSON 去重索引（`/data/external_sources.json`，删谱时自动清理）。

### 6. P1.5：PWA 完整离线运行支持
- **完整预缓存与 Nginx 校验头**：`vite.config.ts` 的 Workbox `globPatterns` 补齐 `.mjs`（`maximumFileSizeToCacheInBytes` 提升至 5 MiB，完整预缓存 `pdf.worker.min-*.mjs`），`navigateFallbackDenylist` 放行 `/api/`、`/docs`、`/openapi.json`；`piano-pdfs` / `piano-align-packs` / `piano-layouts` 配置 `networkTimeoutSeconds: 3`、`matchOptions: { ignoreSearch: true }`、`cacheableResponse: { statuses: [200] }` 与 80 条 / 90 天过期策略；`nginx.conf` 对 `sw.js`、`registerSW.js`、`manifest.webmanifest` 与 `index.html` 设置 `no-cache` 校验头。
- **离线会话与曲库快照**：登录信息与曲库元数据快照镜像至 `localStorage`（`offlineStore.ts`），仅在明确登出或真实 HTTP `401` 时清除 token，断网/超时/5xx 自动降级为离线曲库（支持关键词/范围过滤）。
- **缓存控制与持久化**：抽屉提供「已离线缓存 X 首 · 容量」、**`缓存到本地`** / **`移除本地缓存`** 与 **`缓存当前列表`** 批量缓存按钮；乐谱卡片显示 **`离线可用`** / **`PDF已缓存`** / **`未缓存`** 徽章；主动缓存时调用 `navigator.storage.persist()` 降低 Safari 回收风险；写入锚点或布局时同步刷新 CacheStorage，规范化无 `?v=` 缓存键防旧数据串读。
- **离线补传队列与状态提示**：顶部与抽屉显示 **`离线模式` / `待同步 N 条`** 横幅与「重试连接」按钮；离线翻页/切模式及结束练琴日志自动入队（`library_pref` 按曲目合并去重，超限优先淘汰旧 `practice_session`），网络恢复或页面切回前台后自动顺序补传并提示同步条数；离线时自动保护导入、管理与锚点保存按钮。

### 7. 大型 PDF 曲集自动拆书 + 双谱联动游标 & 智能半页切分
- **零新增依赖与向后兼容**：复用已有 `pypdf`（在 I/O 函数内懒加载），无需新增 PyPI/npm 依赖或修改 `piano.db` 表结构；临时拆书会话存放在 `/data/book_sessions/`，不会删除 `/data/inbox/` 中的原文件。
- **双渠道大文件导入**：支持浏览器流式上传最高 **300 MB** PDF（`nginx.conf` `client_max_body_size 300M` + 后端 1 MiB 分块写入），也推荐将 200+ 页大曲集直接放入飞牛目录 `/vol1/1000/Docker/piano/data/inbox/`，在抽屉「导入 → **曲集拆书**」面板一键扫描分析。
- **三级曲目切分识别**（`backend/app/book_splitter.py`）：按 `pdf_outline`（书签目录）→ `text_layout_heuristic`（文本层版式启发式：支持空密码权限解密、`cm * tm` 仿射坐标变换、同行逐字中文片段合并、简谱 `1=D` 调号兜底、空格分隔教学模板关键词、优先大字号居中曲名而非行内 `《...》` 引用）→ `manual_fallback`（纯扫描件手动拆书）降级。
- **可视化校对与按需单页预览**（`BookSplitterModal.tsx`）：支持逐曲勾选、修改曲名/调号/起止页、并入上首、拆分、删除与手动新增曲目；右侧按需拉取单页 PDF 渲染（16 页内存缓存），并可一键设为选中曲的起始/结束页；确认提交时单次打开 `PdfReader` 批量切分入库，生成 `OMRJob(engine="book-split-v1", status="ready")`。
- **双谱联动游标**：针对上下对齐的「五线谱 + 简谱」教学谱，切换底部 **`光标:双谱`** 后由 `expandSystemsForDualNotation` 将大谱表高亮框向下扩展覆盖对应简谱行；对紧凑 6 行古典谱（行间空白均 `< 0.055`）自动保持原始五线谱框体不被误扩。
- **智能空白带半页切分**：`computeSmartSplitRatio` 在 `[0.32, 0.66]` 区间内将半页切分线吸附至最接近 `0.5` 的行间（或双谱组间）空白带，避免一刀切开同一行五线谱与简谱；`ScoreViewer` 通过 `flexGrow` / `flexBasis: 0` 动态分配上下半页高度，保证音符缩放比例一致。

### 8. 批量导入与自动识别（多文件 / ZIP / 服务端目录）
- **三种批量入口**（抽屉「导入 → **批量导入**」）：
  - **多文件批量上传**：一次多选多个已拆分的 PDF 及同名对齐轨（`.mid` / `.midi` / `.musicxml` / `.xml` / `.mxl` / `.json`），上限 300 MB / 300 个文件。
  - **ZIP 压缩包上传**：自动识别 UTF-8 与 Windows GBK/GB18030 中文文件名，忽略 `__MACOSX` 与隐藏文件，拦截 `../` 路径穿越与超限解压（解压上限 500 MB），多级子目录自动转为标签，包内同目录同名对齐轨自动配对。
  - **服务端目录扫描**：大批量文件直接放入飞牛 `/vol1/1000/Docker/piano/data/batch_import/`，支持扫描全部目录、按子目录扫描或解压根目录 `.zip`；导入或取消绝不会删除原文件。
- **自动元数据识别与去重**（`backend/app/batch_importer.py`）：自动清洗文件名前缀序号（`01_`、`第01首_`）与后缀调号，遇到 `page_1-4.pdf` / `scan_001.pdf` 等通用文件名时优先采用 PDF 首页文本层或元数据识别曲名并过滤软件垃圾元数据（如 `Microsoft Word` / `CamScanner`），同时比对现有曲库标记同名疑似重复项（同名且同页数默认取消勾选）。
- **可视化校对与逐首容错入库**（`BatchImportModal.tsx`）：支持逐曲编辑曲名/调号/作曲家/标签、一键换用首页识别曲名、按需单页预览（16 页内存缓存）及批量选择（全选 / 仅选未入库 / 清空）；提交时逐首事务入库并自动编译同名对齐轨（单个对齐轨或文件异常不会中断其余曲目）。

### 9. P2：教学双谱 OMR 预处理、可选 Homr 容器 & 竖/横屏点击翻页
- **教学双谱预处理**（`backend/app/omr_preprocess.py`）：针对带彩色批注（橘/绿/粉）与浅灰水印的「五线谱 + 简谱」教学谱，纯 Python + 懒加载 Pillow 完成 **色度去彩批注 → 亮度去浅灰水印（`max_luminance=185`）→ 去左右黑边 → 水平投影隔离五线谱行（去除简谱）**。
- **可选 OMR 容器服务**（`omr-service/` + `docker-compose.yml` `profiles: ["omr"]`）：默认 `docker compose up -d --build` 保持轻量不拉取 OMR 依赖；需要自动识谱时执行 `docker compose --profile omr up -d --build` 并在 `.env` 配置 `PIANO_OMR_SERVICE_URL=http://omr:8090`，即可由 `omr_worker.py` 自动完成「PDF → 逐页 300 DPI 软灰度预处理（自适应留白、防截取 `8va`/上加线） → Homr → 谱表退化自动对比原图择优 → MusicXML → `build_alignment_pack`」。模型权重持久化于宿主机 `/vol1/1000/Docker/piano/data/homr_models/`（挂载至 `/models`），支持自动解压 `.zip` 并软链至 Homr 目录；重建容器不再丢失权重。管理员可在抽屉「管理 → **OMR 服务与模型监控**」查看权重状态、执行「扫描权重目录 / 联网拉取权重」、一键「复制日志」、查看实时容器/后端日志，并支持 **单曲/全部手动停止识别**。
- **单页 / 双页全屏点击翻页**（`pageTurner.ts` + `ScoreViewer.tsx`）：演奏时在**单页**或**双页**模式下，**竖屏**点击上半屏 = 上一页、下半屏 = 下一页；**横屏**点击左半屏 = 上一页、右半屏 = 下一页（附 220 ms 轻微半屏闪烁反馈）；半页预翻模式保留左右边缘热区避免误触。

### 10. 曲库批量管理（入库 / 缓存 / 串行 OMR / 删除）
- **多选批量操作面板**（`LibraryDrawer.tsx`）：曲库缓存栏新增 **`批量管理` / `完成`** 切换（原 `缓存当前列表` 精简为 **`缓存全部`**）；进入多选模式后点击卡片切换勾选，提供 **`全选` / `反选` / `清空`**、**`批量入库` / `移出`**、**`批量缓存` / `清缓存`**、**`重新识别 (N)`** 与 **`批量删除 (N)`**。
- **后端批量接口、串行 OMR 队列与重启自动续跑**：新增 `POST /api/scores/batch/library`、`POST /api/scores/batch/omr-retry` 与 `POST /api/scores/batch/delete`，均做 ID 保序去重与权限校验并返回跳过明细（`skipped`）；单曲与批量 OMR 重试统一经 `SerialJobQueue` 单线程 FIFO 串行调度（防飞牛 CPU/RAM 打满与 SQLite 写锁冲突），单任务异常不会中断后台 worker。后端启动时自动扫描并续跑未完成的 `pending`/`processing` 任务；支持通过 `POST /api/scores/{id}/omr/cancel` 与 `POST /api/omr/cancel-all` 手动停止单曲或全部识别并立即终止运行中的 Homr 子进程。
- **自动状态刷新与资源清理**：只要当前列表中存在 `pending` / `processing` 状态的曲目，曲库抽屉自动每 **4s** 轮询刷新直到完成；删除（单删或批删）同步清理 `/data/omr_work/score_{id}` 等临时目录，若删及正在演奏的曲目则自动停止跟弹并重置状态。

### 11. 双引擎 OMR（Homr + Audiveris）、可选 VLM 补刀与权限收紧
- **Audiveris 第二 OMR 引擎**（`audiveris-service/` + `docker-compose.yml` `profiles: ["audiveris"]`）：与 `omr-service` 保持完全一致的 HTTP 契约（`/health`、`/logs`、`/cancel`、`/recognize`、`/render-and-recognize-page`）。当同时配置 `PIANO_OMR_SERVICE_URL` 与 `PIANO_AUDIVERIS_SERVICE_URL` 时，`omr_worker.py` 自动按 `PIANO_OMR_PRIMARY_ENGINE`（`auto` / `homr` / `audiveris`）路由并在主引擎失败、空页或谱表退化时触发备用引擎对比择优（复用 `assess_musicxml_quality`）；点击停止识别时向所有已配置引擎广播 `/cancel`。
- **可选外部 VLM 退化行 JSON 补刀**（`backend/app/vlm_repair.py`）：纯标准库实现，默认关闭（不影响无 API Key 的纯内网部署）。开启 `PIANO_VLM_ENABLED=true` 并配置 OpenAI 兼容视觉接口后，仅在对齐特征包仍存在空小节时将对应原图发送给 VLM，要求返回**轻量结构化 JSON**（调号 + 小节 + 拍点音高），校验后**仅局部修补**退化小节帧而不覆盖正常识别的段落；API 异常时自动跳过不阻塞主流程。
- **权限收紧（RBAC）**：除 `admin` 外，普通用户仅保留**浏览/演奏/跟弹、本地离线缓存（缓存/清缓存）、加入/移出我的曲库**及个人练琴记录能力；**识别（重试/批量重试/停止/停止全部）、对齐（上传对齐轨/页码与行级校准/布局保存）以及删除（单删/批删）**均已收紧为 `admin` 专属（后端 `require_admin` 强制校验 + 前端隐藏对应按钮）。

### 12. 双引擎/VLM 控制台、练琴统计面板、密码管理与半页点击翻页
- **管理员双引擎重识与单曲 VLM 补刀**：曲库顶部新增 **`重识引擎`** 选择器（`自动对比` / `Homr` / `Audiveris`），经 `OMRJob.engine` 编码 `retry:{engine}` 强制重跑 OMR 识别（不再误走旧对齐轨快路径）并清理被替换的旧对齐文件；已有对齐轨的曲目卡片新增 **`VLM 补刀`** 按钮（`POST /api/scores/{id}/omr/vlm-repair`），仅针对空小节请求 `omr-service`/`audiveris-service` 新增的 `POST /render-page` 渲染原图并局部修补。管理面板同步展示 **Homr / Audiveris / VLM** 状态徽章、路由模式及三路日志切换（Homr / Audiveris / 后端调度）。
- **练琴记录与统计面板**（`backend/app/practice_stats.py` + `GET /api/sessions/summary`）：抽屉新增 **`练琴`** Tab（登录后可见），展示累计练琴时长、累计次数与曲目数、近 7 天练琴统计、连续练琴天数、**常练曲目榜**（可点击直达乐谱）以及**最近练琴记录**（含跟弹模式与平均置信度），为后续演奏打分预留数据入口。
- **用户密码修改与管理员重置**：账号栏新增 **`改密`** 内联表单（`POST /api/auth/change-password`，校验当前密码与新密码长度）；管理面板「用户管理」每行支持管理员直接 **`改密`** 重置用户密码。
- **上下分页（半页预翻）点击翻页**（`pageTurner.ts` + `ScoreViewer.tsx`）：`single`、`half`（上下分页）、`spread` 三种翻页模式统一支持全屏方向轻点翻页——**竖屏**上半屏 = 上一页 / 下半屏 = 下一页，**横屏**左半屏 = 上一页 / 右半屏 = 下一页。

### 13. 底部控制栏放大（2x）与多邻国风格练琴成长中心
- **底部悬浮控制栏放大约 2 倍**（`App.tsx` + `ScoreViewer.tsx`）：放大翻页按钮、页码、翻页模式切换、光标/灵敏度/校准按钮、跟弹主按钮与实时音量电平条（适配 iPad 谱架触控），并同步上调 L1 边缘进度轨与三种视图底部留白（`pb-24 sm:pb-28`），避免遮挡最底行谱面。
- **多邻国风格练琴成长中心**（`backend/app/practice_stats.py` + `PracticeStatsPanel.tsx`）：按设备本地时区（`tz_offset_minutes`）统计连胜天数（区分 `今日已打卡` / `今日待打卡 · 别断签!` / `开启今日连胜` 与历史最长连胜）、SVG 环形**每日练琴目标**（支持 `10 / 15 / 30 / 60 分钟` 切换并持久化）、**7 天火焰打卡条**、**XP 经验与段位等级进度条**（含高置信 DTW 与每日达标奖励 XP）、**近 7 天练琴时长柱状图**、**近 28 天打卡热力图**、**6 项里程碑成就徽章**，以及带排名与进度条的常练曲目榜与最近练琴记录。

### 14. 全量 / 分拆数据备份恢复与异步进度展示（零新增依赖）
- **管理员三分拆 ZIP 备份与安全恢复**（`backend/app/backup_manager.py` + `AdminBackupPanel.tsx`，纯 Python 标准库）：
  - **全量备份（`full`）**：打包全部 PDF 乐谱（`files/pdf/*`）、全部识别出的 `MusicXML`/`MXL`/对齐轨与 `score_*.align.json`/`score_*.layout.json`（`files/align/*`）、外部来源索引 `external_sources.json`、SQLite 热快照 `db/piano.db`、可移植 `db/data.json`（全部 7 张表）以及每位账号独立快照 `accounts/*.summary.json`。
  - **用户数据备份（`user_data`）**：仅包含 `users`、`user_library`、`practice_sessions`、`user_score_settings`（按曲节拍偏好）、`user_streak_settings`（冻结卡/固定休息日）、`accounts/*.summary.json` 及轻量 `scores_index`；恢复时保留现有 `scores` 与磁盘 PDF/识别文件，并按 `(title, composer)` 自动重映射 `score_id`。
  - **乐谱识别数据备份（`score_omr`）**：仅包含 `scores`、`omr_jobs`、`files/align/*` 与 `external_sources.json`；恢复时保留现有用户、收藏、练琴记录与磁盘 PDF（同时兼容旧版 `data_only` 备份包）。
  - **全链路进度展示与防超时**：服务端创建/恢复经 `BackupTaskManager` 后台线程异步执行（返回 `task_id` 并提供 `/api/admin/backups/tasks/active` 与 `/tasks/{task_id}` 轮询，刷新页面不中断、规避 Nginx 300s 超时）；前端上传恢复（管理员 `.zip` / 个人 `.json`）使用 `XMLHttpRequest` `upload.onprogress`，下载备份使用 `fetch` `ReadableStream` + `Content-Length` 展示实时进度条。
  - **安全恢复与持久化**：服务端备份存于飞牛宿主机 `/vol1/1000/Docker/piano/data/backups/`，恢复前自动停止 OMR 任务、释放连接池并生成 `pre-restore-*.zip` 安全快照，拦截路径穿越与空 `users` 异常包并在单事务内原子提交/回滚。
- **个人账号导出与幂等合并恢复**（`PracticeStatsPanel.tsx`）：所有登录用户可在「练琴」Tab 底部一键导出 `piano-account-<username>-<timestamp>.json`（含收藏库与偏好、全部练琴记录、按曲节拍偏好、固定休息日与冻结记录、每日目标及连胜/XP/成就快照，**不含密码哈希**）；导入 `.json` 时自动匹配乐谱并幂等合并去重。

### 15. P2.5：导入权限收口、蓝牙踏板/键盘、智能节拍器与连胜保护方案 C
- **普通用户取消导入功能**：全部 16 个导入接口（单曲上传、Mutopia/URL 外部导入、曲集拆书、批量导入）统一收紧为 `require_admin`；前端非管理员隐藏「导入」Tab 并自动重定向。
- **蓝牙翻页踏板 / 外接键盘支持**（`frontend/src/core/keyboardControl.ts` + `App.tsx`）：适配 Donner / AirTurn 等标准 HID 蓝牙踏板（`←/→/↑/↓/PgUp/PgDn` 翻页、`M` 开关节拍器、`Space` 可在「跟弹」与「下一页」间切换），内置输入框/弹窗防误触、`repeat` 过滤与 180ms 防连发节流，并联动 `ScoreViewer` 220ms 轻闪反馈。
- **内置智能节拍器**（`frontend/src/platform/metronome.ts` + `MetronomePopover.tsx`）：Web Audio API Lookahead 毫秒级纯合成调度（完全离线可用），支持 **BPM 30–240 / 拍号（2/4、3/4、4/4、6/8）/ 预备拍（0/1/2 小节）/ Tap 连点测速 / ×60% 与 ×80% 慢练倍率**；内置 **`预备发声→视觉`**（专为传统钢琴跟弹防麦克风干扰）、`纯视觉闪烁` 与 `全程有声` 三模式，谱面边缘脉冲 + 顶部拍点灯；按用户与曲目独立持久化至新表 `user_score_settings`（`create_all` 自动建表，并镜像 `localStorage`）。
- **连胜冻结卡 + 每周固定休息日保护（方案 C）**（`backend/app/practice_stats.py` + `PracticeStatsPanel.tsx`）：用户可自选每周最多 **2 天** 固定休息日（`rest_today` / `rest_day` 状态不中断连胜且不扣卡）；每累计 **300 XP** 或达成 **连续 7 天** 自动获赠 1 张冻结卡（上限 **2 张**），非休息日断签自动消耗保护（7 天打卡条与 28 天热力图展示冰蓝雪花 `frozen` 与 `休` 标识）。历史冻结记录持久化于新表 `user_streak_settings`。

---

## 核心 API 一览（契约见 `/docs` 与 `/openapi.json`）

| 分组 | 接口 | 说明 |
| :--- | :--- | :--- |
| 系统 / 认证 | `GET /api/health`、`POST /api/auth/register`、`POST /api/auth/login`、`GET /api/auth/me`、`POST /api/auth/change-password` | 健康检查、JWT 登录注册、会话校验与自助改密 |
| 曲库 / 文件 | `GET/POST /api/scores`、`GET /api/scores/counts`、`GET/PATCH/DELETE /api/scores/{id}`、`GET /api/scores/{id}/pdf` | 搜索、分库数量统计、管理（上传需 admin）与 PDF 流式渲染 |
| 批量管理 | `POST /api/scores/batch/library`、`POST /api/scores/batch/omr-retry`、`POST /api/scores/batch/delete` | 批量入库/移出（登录可用），批量 OMR 与删除（需 admin） |
| 批量导入 | `GET /api/batch/directory`、`POST /api/batch/analyze-files`、`POST /api/batch/analyze-zip`、`POST /api/batch/analyze-directory`、`GET /api/batch/sessions/{id}/items/{item}/page/{p}/pdf`、`POST /api/batch/sessions/{id}/commit`、`DELETE /api/batch/sessions/{id}` | 多文件 / ZIP / 目录扫描导入（**仅 admin**） |
| 曲集拆书 | `GET /api/books/inbox`、`POST /api/books/analyze-inbox`、`POST /api/books/analyze-upload`、`GET /api/books/sessions/{id}/page/{p}/pdf`、`POST /api/books/sessions/{id}/commit`、`DELETE /api/books/sessions/{id}` | 大型 PDF 曲集拆分与入库（**仅 admin**） |
| 外部导入 | `GET /api/external/search`、`POST /api/external/import` | Mutopia 搜索与直链 URL 配对导入（**仅 admin**） |
| 对齐 / 校准 | `GET /api/scores/{id}/align-pack`、`POST /api/scores/{id}/align`、`PUT /api/scores/{id}/align-anchors` | 懒编译/读取特征包、绑定/更新对齐轨、页码锚点校准 |
| 谱面布局 | `GET/PUT /api/scores/{id}/layout` | 读取/保存大谱表行坐标与行级小节微调（含 `layout_version=2`） |
| 我的曲库 / 节拍器 | `POST/DELETE/PATCH /api/library/{id}`、`GET/PUT /api/library/{id}/metronome` | 收藏入库/移出、翻页偏好及按曲保存 BPM/拍号/预备拍/提示模式 |
| OMR / 会话 | `GET /api/omr/status`、`GET /api/scores/{id}/omr/preview/{p}`、`POST /api/scores/{id}/omr/retry`、`POST /api/scores/{id}/omr/vlm-repair`、`POST /api/scores/{id}/omr/cancel`、`POST /api/omr/cancel-all`、`POST/GET /api/sessions`、`GET /api/sessions/summary`、`PUT /api/sessions/streak-settings` | OMR 状态与控制、练琴记录、多邻国成长中心及每周固定休息日设置 |
| 个人备份 | `GET /api/account/backup`、`POST /api/account/restore` | 导出/合并恢复个人收藏、练琴记录、节拍偏好、冻结/休息日与成就快照（含 `Content-Length` 进度，不含密码） |
| 管理员 | `GET/PATCH /api/admin/users`、`GET /api/admin/omr-jobs`、`GET /api/admin/omr-diagnostics`、`POST /api/admin/omr-models/sync`、`GET/POST /api/admin/backups`、`GET /api/admin/backups/tasks/active`、`GET /api/admin/backups/tasks/{id}`、`GET /api/admin/backups/{f}/download`、`DELETE /api/admin/backups/{f}`、`POST /api/admin/backups/{f}/restore`、`POST /api/admin/backups/restore-upload` | 用户管理、OMR 监控、三分拆异步备份恢复与任务进度轮询 |

---

## 飞牛（fnOS x64）部署与运维速查

### 首次部署
```bash
cp .env.example .env
# 编辑 .env，务必修改 PIANO_SECRET_KEY、管理员密码与 PIANO_LAN_IP
# 如 NAS 无法直连海外站点，可取消注释并配置 HTTP_PROXY / HTTPS_PROXY
docker compose up -d --build
tailscale serve --bg --https=8443 http://127.0.0.1:8088
```

### 日常更新
```bash
cd /vol1/1000/Docker/piano && git pull && sudo docker compose up -d --build backend frontend && sudo docker compose restart frontend
```
- **如需仅更新前端而不中断正在进行的 OMR 队列**：
  ```bash
  cd /vol1/1000/Docker/piano && git pull && sudo docker compose up -d --build --no-deps frontend
  ```
- **如需启用/升级 P2 OMR 自动识别容器**（需在 `.env` 设置 `PIANO_OMR_SERVICE_URL=http://omr:8090`）：
  ```bash
  docker compose --profile omr up -d --build
  ```
- **若本地改过 `Caddyfile` 导致 pull 冲突**：`git checkout -- Caddyfile && git pull && docker compose up -d --build`
- **若飞牛直连 GitHub 卡死**：
  ```bash
  curl -L https://github.com/parrot1341/piano/archive/refs/heads/main.tar.gz -o /tmp/p.tar.gz
  tar -xzf /tmp/p.tar.gz -C /tmp
  cp -r /tmp/piano-main/{backend,frontend,omr-service,docker-compose.yml,README.md} .
  rm -rf /tmp/piano-main /tmp/p.tar.gz
  docker compose up -d --build
  ```
- **导出 Caddy 根证书给 iPad**：`docker cp piano-caddy:/data/caddy/pki/authorities/local/root.crt ./caddy-root.crt`

---

## 本地开发与测试基线

```bash
# 后端编译与单元测试（当前 70/70 通过）
cd backend && python3 -m py_compile app/*.py && python3 -m unittest discover -s tests -v

# 前端核心算法测试（当前 scoreFollower 6/6 + systemDetector 6/6 + offlineLogic 9/9 + pageTurner 3/3 + keyboardControl 4/4 通过）
cd frontend && npm install
./node_modules/.bin/esbuild tests/scoreFollower.test.ts --bundle --platform=node --format=esm --outfile=/tmp/scoreFollower.test.mjs && node --test /tmp/scoreFollower.test.mjs
./node_modules/.bin/esbuild tests/systemDetector.test.ts --bundle --platform=node --format=esm --outfile=/tmp/systemDetector.test.mjs && node --test /tmp/systemDetector.test.mjs
./node_modules/.bin/esbuild tests/offlineLogic.test.ts --bundle --platform=node --format=esm --outfile=/tmp/offlineLogic.test.mjs && node --test /tmp/offlineLogic.test.mjs
./node_modules/.bin/esbuild tests/pageTurner.test.ts --bundle --platform=node --format=esm --outfile=/tmp/pageTurner.test.mjs && node --test /tmp/pageTurner.test.mjs
./node_modules/.bin/esbuild tests/keyboardControl.test.ts --bundle --platform=node --format=esm --outfile=/tmp/keyboardControl.test.mjs && node --test /tmp/keyboardControl.test.mjs
rm -f /tmp/*.test.mjs

# 前端生产构建（tsc -b && vite build + PWA）
npm run build
```

---

## 关键技术细节与避坑清单

1. **iPad WebKit 安全上下文限制**：Safari 与 Brave 底层均为 WebKit，在 `http://` 或未受信任的自签证书下会直接把 `navigator.mediaDevices` 置为 `undefined`。Tailscale 必须访问 `*.ts.net:8443` 域名；Caddy `9443` 必须在 iPad「设置 → 通用 → 关于本机 → 证书信任设置」开启完全信任。
2. **Caddy 纯 IP HTTPS 与 SNI**：浏览器访问纯 IP（如 `192.168.1.104:9443`）不发送 SNI，`Caddyfile` 必须保留 `default_sni`，否则报 `tlsv1 alert internal error`。
3. **AudioContext 手势与节点拉取**：`AudioContext` 必须在用户点击手势内创建/恢复；`AudioWorkletNode` 需串联静音 `GainNode(0)` 到 `ctx.destination`，保证 WebKit 持续触发回调。
4. **传统钢琴与反复记号**：踩延音踏板保持期间由衰减冻结保护防止游标漂移；不同来源 MIDI 对反复记号处理不一（例如 Mutopia《致爱丽丝》未展开反复、1/8 弱起小节计为 `M1`），验证纯跟弹精度建议优先使用无反复无弱起的 **BWV 846**。
5. **无 Alembic 的 SQLite 兼容性**：对齐特征包、布局 JSON 与外部来源去重索引（`external_sources.json`）独立存储于 `/data/`，新增节拍器偏好与冻结卡均使用独立新表（`user_score_settings` / `user_streak_settings`）经 `Base.metadata.create_all` 自动创建，升级无需手动迁移飞牛上的 `piano.db`。
6. **密钥与数据安全**：本仓库为 Public，`.env`、`data/`、`caddy_data/`、`caddy_config/` 已在 `.gitignore` 中忽略；部署后请及时修改默认密钥/密码并定期备份 `./data`。
7. **外部下载代理与安全**：若飞牛 NAS 访问 Mutopia 或外网直链超时，可在 `.env` 中取消注释 `HTTP_PROXY` / `HTTPS_PROXY`（也支持 `PIANO_HTTP_PROXY` / `PIANO_HTTPS_PROXY`）后执行 `docker compose up -d`。服务端默认屏蔽局域网/回环/CGNAT/链路本地地址，防止 SSRF 风险。
8. **PWA 离线缓存键与更新**：客户端已统一去除 `align-pack` / `layout` 的 `?v=` 查询参数并在写入前清理历史变体，防止 `ignoreSearch: true` 命中旧版本；`nginx.conf` 对 `sw.js`、`index.html` 与 `manifest.webmanifest` 下发 `no-cache`，联网时自动拉取新版 Service Worker，离线时不影响已预缓存的外壳与 `pdf.worker.min-*.js`。为避免 `nginx:1.27-alpine` 默认把 `.mjs` 当作 `application/octet-stream` 返回导致 PDF.js worker 加载失败，构建时已将 `pdf.worker.min` 输出为 `.js`，同时在 `nginx.conf` 中显式将 `.mjs` 映射为 `text/javascript` 并禁止 `/assets/` 回退到 `index.html`。
9. **200+ 页大曲集与拆书会话管理**：大文件推荐直接放入飞牛 `/vol1/1000/Docker/piano/data/inbox/`，避免 iPad 浏览器长时间上传大文件；拆书提交或取消仅清理 `/data/book_sessions/` 下的临时会话，不会删除 `inbox/` 中的源 PDF。预览接口位于 `/api/books/` 下，不会被 Workbox 离线缓存规则误缓存。
10. **批量导入目录与临时会话**：手动拆分后的单曲 PDF、ZIP 或同名对齐轨可放入飞牛 `/vol1/1000/Docker/piano/data/batch_import/`；临时会话与解压文件存于 `/data/batch_sessions/`（24 小时自动清理），提交或取消绝不会删除 `batch_import/` 原文件。`nginx.conf` 已补齐 `proxy_send_timeout 300s`，防止大体积上传在弱网 Wi-Fi 下被提前断开。
11. **OMR 串行队列、自动续跑与手动停止**：单曲与批量重新识别统一经过 `SerialJobQueue`（单线程 FIFO 去重队列）调度，防止多个 Homr 识别任务并发占满飞牛 CPU/RAM 或引发 SQLite 写锁冲突；后端重启时自动恢复数据库中未完成的 `pending`/`processing` 任务并合并重复任务。支持单曲（`POST /api/scores/{id}/omr/cancel`）与全部（`POST /api/omr/cancel-all`）手动停止，立即取消队列任务并调用 `omr-service` `POST /cancel` 终止运行中的 Homr 进程（若乐谱原有可用对齐轨则自动保留 `ready` 状态）。
12. **OMR 模型权重持久化、实时监控与容错跟弹**：`piano-omr` 将宿主机 `/vol1/1000/Docker/piano/data/homr_models/` 挂载为 `/models`，启动时自动解压 `.zip` 并软链至 Homr 目录（重建容器不会丢失）；缺少权重时快速返回 `503` 提示。推理期间通过 `Popen` 流式采集实时日志，管理员可在「管理 → OMR 服务与模型监控」直接查看与一键复制日志。前端 `ScoreFollower` 内置空/漏识小节穿透与向前桥接容错，并按半音归一化 Chroma 频段权重，降低高频泛音干扰与局部漏识导致的卡死风险。
13. **iPadOS WebKit 对 Web MIDI 的限制**：截至 2026 年底，iPadOS/iOS Safari 及所有 iOS 浏览器仍不支持 W3C `navigator.requestMIDIAccess`。远期接入电钢 MIDI 时，可走桌面/Android Chrome、iPad 专用桥接浏览器（如 MIDIWeb Browser）、局域网 MIDI-to-WebSocket 转发或阶段 4 原生 `CoreMIDI`。

---

## 后续开发计划（Roadmap）

1. ~~**P1 — 外部渠道下载并入库**~~（已完成）：直链 URL 导入 + Mutopia 公有领域搜索一键配对拉取 PDF & MIDI（含多乐章 `.zip`）、可选代理透传、URL 去重、魔数校验与 SSRF 防护。
2. ~~**P1.5 — PWA 完整离线运行支持**~~（已完成）：预缓存 `pdf.worker.min-*.js`、`NetworkFirst` 超时与 `ignoreSearch`、Nginx 校验头、会话/曲库快照镜像、主动单曲/批量缓存与 `离线可用` 徽章、离线状态提示及重连自动补传队列。
3. ~~**Step 1 — 大型 PDF 曲集自动拆书 + 双谱联动游标 & 智能半页切分**~~（已完成）：支持 300 MB 上传 / NAS `inbox` 扫描、书签与文本层版式三级识别、按需单页预览与批量入库、`光标:双谱` 联动框选及空白带智能半页切分。
4. ~~**批量导入与自动识别**~~（已完成）：支持多文件上传、ZIP 压缩包上传（兼容 UTF-8 / GB18030 中文与子目录标签）及服务端 `/vol1/1000/Docker/piano/data/batch_import/` 扫描、首页曲名/调号识别、同名对齐轨配对、重复检测与逐首容错入库。
5. ~~**P2 — 阶段 3（OMR 预处理 & 双引擎容器）+ 竖/横屏点击翻页**~~（已完成）：教学双谱去色/去水印/去黑边/隔离五线谱预处理、可选 `omr-service/` 与 `audiveris-service/` 双引擎路由、可选 VLM JSON 局部补刀及全模式点击翻页。
6. ~~**曲库批量管理 + 练琴成长中心 + 备份恢复**~~（已完成）：多选批量操作、2x 底栏、多邻国式练琴统计、全量/分拆备份恢复。
7. ~~**P2.5 — 权限收口、备份三分拆进度条、蓝牙踏板、智能节拍器与连胜保护方案 C**~~（已完成）：普通用户取消导入、拆分 `full`/`user_data`/`score_omr` 并支持异步后台任务/XHR/流式下载进度条、蓝牙 HID 踏板/键盘映射、按曲保存 BPM 的 Web Audio Lookahead 智能节拍器（含预备发声→视觉闪烁）及冻结卡+固定休息日连胜保护。
8. **P3 — 练琴体验与运维优化**：反复记号展开策略、行级边界可视化拖拽微调（解决紧凑排版末行紧贴底栏问题）、示范音频导入（Audio-to-Audio Chroma 模板）、可选 GitHub Actions 自动推送 x64 镜像至 GHCR；可选加餐：自动裁白边 + 夜间护眼/暖色纸张模式、手写指法批注图层、单曲自录回放对比。
9. **P4 — 互动识谱、电钢直连、演奏打分与原生迁移（远期）**：
   - **等待模式（Wait Mode，已搁置待排期）**：在 `align_builder` 导出 `wait_steps` 和弦步进序列，支持宽容麦克风复音匹配 + 一键/踏板跳过及高精度 MIDI 逐音等待。
   - **电钢 Web MIDI 直连（已搁置待排期）**：抽象统一 `NoteInputSource` 输入层，支持桌面/Android/MIDIWeb 浏览器 Web MIDI 直连，以及可选局域网 MIDI-to-WebSocket 桥接方案适配 iPad Safari PWA。
   - **演奏打分与原生客户端**：基于已预留的 `AlignmentEvent` 与 `practice_sessions` 实现独立 `ScoringEngine`；按需通过 **Capacitor** 套壳或基于 OpenAPI 契约重写原生 **SwiftUI** 客户端（接入原生 `CoreMIDI` 与 `AVAudioEngine`）。
