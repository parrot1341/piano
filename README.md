# Piano Studio

面向 **iPad 传统钢琴练习** 的自托管单页 PWA 应用，无需 Apple 开发者账号，部署在 **x86_64 飞牛（fnOS）NAS + Tailscale** 上即可开箱使用。

## 目录结构

```text
piano/
├── frontend/              # React + TypeScript + Vite + PWA 单页演奏工作台
│   └── src/
│       ├── core/          # 纯逻辑核心层（无 DOM 依赖，便于未来迁移 SwiftUI/Capacitor）
│       │   ├── scoreFollower.ts # 12 维 Chroma + Onset 折扣前向 Viterbi / Online DTW 跟弹引擎
│       │   ├── pageTurner.ts    # 单页 / 半页预翻 / 横屏双页状态机
│       │   └── types.ts         # 领域模型与 AlignmentPack / AlignmentEvent 契约
│       ├── platform/      # 平台适配层（AudioWorklet 4x 降采样 FFT + Wake Lock）
│       ├── api/           # REST API 客户端（对应后端 OpenAPI 契约）
│       └── components/    # ScoreViewer、LibraryDrawer 与 AlignCalibratorModal
├── backend/               # FastAPI + SQLite + JWT + 对齐特征包编译 & 异步 OMR 接口
│   └── app/
│       ├── align_builder.py # 纯 Python 标准库解析 .mid/.musicxml/.mxl/.json 并生成对齐包
│       ├── models.py        # 用户、全局曲库、我的曲库、OMR 任务、演奏会话（预留打分）
│       ├── omr_worker.py    # 后台特征包编译流水线（阶段 3 接入 Homr/Audiveris）
│       └── main.py          # RESTful API 与 OpenAPI 文档 (/docs)
├── docker-compose.yml     # 飞牛 x64 一键部署（8088 HTTP + 9443 Caddy 局域网 HTTPS）
├── Caddyfile              # 局域网自签 HTTPS（含 default_sni 适配 iPad IP 访问）
└── .env.example           # 环境变量模板
```

## 已实现功能

### 阶段 1（已完成）
- **单页整合工作台**：曲库搜索、账号登录/注册、扫描版 PDF 上传导入、管理员面板、全屏乐谱演奏全部整合在同一页面。
- **账号与曲库管理**：默认自动初始化管理员账号（可通过 `.env` 自定义）；支持「公共曲库 / 私有乐谱」与一键加入/移出「我的曲库」，记录个人翻页偏好与上次停留页码。
- **演奏与翻页**：基于 `pdfjs-dist` 渲染扫描版 PDF，支持**单页 / 半页预翻（推荐）/ 横屏双页**三种模式、左右边缘轻点手动翻页、Screen Wake Lock 防熄屏。

### 阶段 2（已完成）
- **零新增依赖对齐特征包编译器**（`backend/app/align_builder.py`）：
  - 支持标准 MIDI（Format 0/1/2、变速表、拍号表、**CC 64 延音踏板建模**）、MusicXML / 压缩 `.mxl`（多声部 `<backup>`/`<forward>`、和弦 `<chord/>`、延音线 `<tie>` 与 `<print new-page="yes"/>` 分页锚点）以及预置 `.json`。
  - 自动生成 80 ms 帧率 12 维 **L2 归一化谐波 Chroma + 起音包络 + 页码锚点**，并兼容阶段 1 已有 SQLite 数据库（首次读取自动懒编译 `score_{id}.align.json`）。
- **实时音频 DSP**（`frontend/src/platform/audio.ts`）：
  - 自包含 `AudioWorklet`：5 抽头抗混叠低通滤波 + 4x 降采样 + 2048 点 FFT（低音区半音分辨率更高）+ 慢速底噪估计 + CLP 对数压缩 + 半波整流 Spectral Flux 起音检测（自动兼容回退高分辨率 `AnalyserNode`）。
- **传统钢琴跟弹对齐引擎**（`frontend/src/core/scoreFollower.ts`）：
  - 因果窗口折扣前向 Viterbi / Online DTW，防反复主题跨页误跳，适配 0.35x 慢练至 2.5x 快弹；内置静音门限与**延音踏板衰减冻结保护**。
  - **双页模式**按双页跨度计算进度，避免翻左页后提前翻页；无对齐轨时自动平滑回退到音量估算模式。
- **工作台交互升级**：
  - 顶部状态胶囊显示 `DTW 精准跟弹` / `音量估算`、当前小节 `M/Total`、置信度指示灯与延音保持状态。
  - 底部控制条增加麦克风灵敏度切换（`标准 / 高灵 / 抗噪`）、`光标:开/关` 切换与**页码/行级小节锚点校准弹窗**。
  - 曲库卡片支持一键**绑定/更新对齐轨**（无需重新上传 PDF）。
- **谱面演奏进度可视化（L1 + L2）**：
  - **L1 边缘进度轨**：乐谱右侧垂直进度条，标出 **68% 半页预翻刻度** 与 **92% 自动翻页刻度**，颜色随置信度与延音保持状态动态变化，半页模式下高亮当前焦点半页。
  - **L2 大谱表行高亮与平滑光标**：基于纯 TS 像素水平投影与纵线桥接算法（`frontend/src/core/systemDetector.ts`）自动识别扫描谱每页的大谱表行坐标并持久化到 NAS（`GET/PUT /api/scores/{id}/layout`）；在谱面上叠加不遮挡音符的 `mix-blend-multiply` 高亮带、带 `M{小节}` 标签的平滑竖线游标与下一行入口预提示，并支持在 `页码校准` 弹窗内做行级小节微调。

## 飞牛（fnOS x64）部署与更新

首次部署：
```bash
cp .env.example .env
# 编辑 .env，务必修改 PIANO_SECRET_KEY、管理员密码与 PIANO_LAN_IP
docker compose up -d --build
tailscale serve --bg --https=8443 http://127.0.0.1:8088
```

两个 HTTPS 入口均可使用（均支持 iPad 麦克风与添加到主屏幕）：
- **Tailscale（免装证书）**：`https://<你的NAS名>.ts.net:8443`
- **纯局域网（信任 Caddy 根证书后）**：`https://<你的PIANO_LAN_IP>:9443`

## 本地开发与测试

```bash
# 后端编译与单元测试
cd backend && python3 -m py_compile app/*.py && python3 -m unittest discover -s tests -v

# 前端核心算法测试与生产构建
cd frontend && npm install
./node_modules/.bin/esbuild tests/scoreFollower.test.ts --bundle --platform=node --format=esm --outfile=/tmp/scoreFollower.test.mjs
node --test /tmp/scoreFollower.test.mjs
npm run build
```

## 后续路线图

- **阶段 3**：在 `backend/app/omr_worker.py` 中接入容器化 OMR 引擎（**Homr / oemer / Audiveris**），自动从扫描版 PDF 生成 MusicXML 并直接喂给阶段 2 的 `build_alignment_pack`。
- **阶段 4**：基于预留的 `AlignmentEvent` 与 `practice_sessions` 实现演奏打分；按需迁移原生 iPadOS 客户端。
