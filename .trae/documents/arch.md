## 1. Architecture Design
```mermaid
graph TD
    A[前端 React 应用] --> B[状态管理 Zustand]
    A --> C[UI 组件库]
    A --> D[本地存储 localStorage]
    B --> E[计时器功能]
    B --> F[任务管理]
    B --> G[统计数据]
    B --> H[设置配置]
```

## 2. Technology Description
- 前端：React@18 + TypeScript + Tailwind CSS@3 + Vite
- 初始化工具：vite-init
- 后端：无（使用本地存储）
- 状态管理：Zustand
- 图标库：lucide-react
- 数据持久化：localStorage

## 3. Route Definitions
| Route | Purpose |
|-------|---------|
| / | 计时页面（默认） |
| /stats | 统计页面 |
| /settings | 设置页面 |

## 4. API Definitions (if backend exists)
不适用

## 5. Server Architecture Diagram (if backend exists)
不适用

## 6. Data Model (if applicable)

### 6.1 Data Model Definition
```mermaid
erDiagram
    TASK ||--o{ POMODORO : has
    TASK {
        string id
        string title
        boolean completed
        number pomodorosCompleted
        number pomodorosEstimated
    }
    POMODORO {
        string id
        string taskId
        string type
        number duration
        string startTime
        string endTime
    }
    SETTINGS {
        number workDuration
        number shortBreak
        number longBreak
        number longBreakInterval
        boolean soundEnabled
        boolean notificationEnabled
        string theme
    }
```

### 6.2 Data Definition Language
不适用（使用localStorage存储）
