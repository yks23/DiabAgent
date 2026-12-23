import os
from contextlib import asynccontextmanager
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from fastapi.responses import FileResponse
from app.config import get_settings
from app.database import init_db
from app.request_logging import RequestLoggedFastAPI
from app.routers import devices, commands, audit, admin, exports
from app import fake_agent

settings = get_settings()


@asynccontextmanager
async def lifespan(app: FastAPI):
    """应用生命周期：启动时创建数据库表，停止时关闭伪AI Agent"""
    # 确保 data 目录存在
    os.makedirs("data", exist_ok=True)
    await init_db()
    print(f"[AAPS Server] 数据库初始化完成")
    print(f"[AAPS Server] 监听地址: http://{settings.HOST}:{settings.PORT}")
    yield
    # 关闭伪 AI Agent
    await fake_agent.stop()
    print("[AAPS Server] 应用关闭")


app = RequestLoggedFastAPI(
    title="AAPS Server API",
    description="""
## 🤖 AI 智能治疗系统 — 数据中枢

本 API 是 AI 智能治疗系统的数据中枢，负责：

- **实时状态中转**：接收 AAPS伴侣 上报的血糖、IOB、COB 等实时数据
- **命令队列管理**：AI Agent 写入治疗命令，AAPS伴侣 轮询执行
- **安全校验**：剂量上限、冷却时间、置信度检查
- **审计日志**：记录所有 AI 决策和执行结果

### 🔐 认证方式    | 接口类型 | 认证方式 | 说明 |
    |:---------|:--------:|:-----|
    | 设备接口 | `X-API-Key` | AAPS伴侣 使用设备 API Key 上报状态、轮询命令 |
    | AI Agent | `X-AI-Key` | AI Agent 使用设备 AI Key：POST 命令用 `X-AI-Key` 请求头 |
    | 只读查询 | `X-AI-Key` / `?ai_key=` | 支持请求头或 URL 参数（方便浏览器测试），也可用 API Key / Admin Key |
    | 管理接口 | `X-Admin-Key` | 管理员使用 Admin Key 访问后台 |

### 📖 数据来源

| 数据类型 | 来源 |
|:---------|:-----|
| ISF、IC、基础率、目标范围 | Nightscout |
| 血糖历史、治疗历史 | Nightscout |
| 实时 IOB、COB、Loop 模式 | AAPS-SERVER |
| 泵连接状态、电量 | AAPS-SERVER |
""",
    version="1.0.0",
    lifespan=lifespan,
)

# CORS 配置（通过 .env 配置，开发阶段允许所有来源）
cors_origins = [o.strip() for o in settings.CORS_ORIGINS.split(",") if o.strip()]
app.add_middleware(
    CORSMiddleware,
    allow_origins=cors_origins,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["X-Request-ID"],
)

# 注册 API 路由
app.include_router(devices.router)
app.include_router(commands.router)
app.include_router(audit.router)
app.include_router(admin.router)
app.include_router(exports.router)

# 静态文件 + 管理后台页面
static_dir = os.path.join(os.path.dirname(__file__), "static")
app.mount("/static", StaticFiles(directory=static_dir), name="static")


@app.get("/admin")
@app.get("/admin/{path:path}")
async def admin_page(path: str = ""):
    """管理后台页面"""
    return FileResponse(os.path.join(static_dir, "index.html"))


@app.get("/")
async def root():
    return {
        "name": "AAPS Server API",
        "version": "1.0.0",
        "description": "AI 智能治疗系统数据中枢",
        "docs": "/docs",
    }


@app.get("/health")
async def health():
    return {"status": "ok"}


if __name__ == "__main__":
    import uvicorn
    uvicorn.run("app.main:app", host=settings.HOST, port=settings.PORT, reload=True)

from app.path_mount import PathMount
app = PathMount(app, 'main')

from app.console_mount import ConsoleMount
app = ConsoleMount(app)
