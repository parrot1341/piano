# Piano Studio

面向 **iPad 传统钢琴练习** 的自托管单页 PWA 应用，无需 Apple 开发者账号，部署在 **x86_64 飞牛（fnOS）NAS + Tailscale** 上即可开箱使用。

## 目录结构

```text
piano/
├── frontend/              # React + TypeScript + Vite + PWA 单页演奏工作台
│   └── src/
│       ├── core/          # 纯逻辑核心层（无 DOM 依赖，便于未来迁移 SwiftUI/Capacitor）
│       ├── platform/      # 平台适配层（麦克风 Chroma 采集、Screen Wake Lock）
│       ├── api/           # REST API 客户端（对应后端 OpenAPI 契约）
│       └── components/    # ScoreViewer（单页/半页预翻/双页）与 LibraryDrawer
├── backend/               # FastAPI + SQLite + JWT + 异步 OMR 任务接口
│   └── app/
│       ├── models.py      # 用户、全局曲库、我的曲库、OMR 任务、演奏会话（预留打分）
│       ├── omr_worker.py  # 异步 OMR 流水线（阶段 3 接入 Homr/Audiveris）
│       └── main.py        # RESTful API 与 OpenAPI 文档 (/docs)
├── docker-compose.yml     # 飞牛 x64 一键部署（单端口 8088 反代前后端）
└── .env.example           # 环境变量模板
```

## 阶段 1 已实现功能

- **单页整合工作台**：曲库搜索、账号登录/注册、扫描版 PDF 上传导入、管理员面板、全屏乐谱演奏全部整合在同一页面。
- **账号与曲库管理**：默认自动初始化管理员账号（可通过 `.env` 自定义）；支持「公共曲库 / 私有乐谱」与一键加入/移出「我的曲库」，记录个人翻页偏好与上次停留页码。
- **演奏与翻页**：基于 `pdfjs-dist` 渲染扫描版 PDF，支持**单页 / 半页预翻（推荐）/ 横屏双页**三种模式、左右边缘轻点翻页、Screen Wake Lock 防熄屏。
- **扩展性预留**：
  - `ScoreFollower` + `AlignmentEvent` 标准事件流 + `practice_sessions` 表，为远期**演奏打分**预留完整架构。
  - OpenAPI 契约（`/openapi.json`）+ 三层解耦（UI / Core / Platform），支持未来平滑套壳 Capacitor 或迁移原生 SwiftUI。

## 飞牛（fnOS x64）部署步骤

1. 在飞牛 Docker 目录拉取或上传本仓库，复制环境变量模板：
   ```bash
   cp .env.example .env
   # 编辑 .env，务必修改 PIANO_SECRET_KEY 与默认管理员密码
   ```
2. 启动服务：
   ```bash
   docker compose up -d --build
   ```
3. 通过 **Tailscale Serve** 开启可信 HTTPS（iPad Safari 安装 PWA 与调用麦克风必须 HTTPS）：
   ```bash
   tailscale serve --bg http://127.0.0.1:8088
   ```
4. 在 iPad Safari 打开 Tailscale 分配的 `https://<你的NAS名>.ts.net` 地址 → 点击「分享」→「添加到主屏幕」，即可全屏练习。

## 本地开发

```bash
# 启动后端
cd backend && pip install -r requirements.txt
PIANO_DATA_DIR=../data uvicorn app.main:app --reload --port 8000

# 启动前端
cd frontend && npm install && npm run dev
```

## 后续路线图

- **阶段 2**：在 `frontend/src/core/scoreFollower.ts` 中接入 **12 维 Chroma + Online DTW** 实时对齐算法，结合传统钢琴踏板混响调优自动翻页。
- **阶段 3**：在 `backend/app/omr_worker.py` 中接入容器化 OMR 引擎（**Homr / oemer / Audiveris**），自动从扫描版 PDF 生成 MusicXML 与页码锚点特征包。
- **阶段 4**：基于预留的 `AlignmentEvent` 与 `practice_sessions` 实现演奏打分；按需迁移原生 iPadOS 客户端。
