#!/usr/bin/env bash
# ── scripts/deploy.sh ─────────────────────────────────────────────────────────
# 在服务器上使用预构建镜像启动/更新服务（无需在服务器上构建，无需下载 bun）
# 用法：
#   bash scripts/deploy.sh                        # 使用默认镜像名
#   bash scripts/deploy.sh myrepo/finclaw 1.0.0  # 自定义仓库和标签
#
# 环境变量：
#   REGISTRY       镜像仓库前缀（与 build-and-push.sh 保持一致）
#   IMAGE_NAME     镜像名，默认 finclaw
#   IMAGE_TAG      镜像标签，默认 latest
#   PULL_IMAGES    是否从仓库拉取镜像，默认 true（若用 docker load 导入则设为 false）
# ─────────────────────────────────────────────────────────────────────────────

set -euo pipefail

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; CYAN='\033[0;36m'; NC='\033[0m'
info()    { echo -e "${CYAN}[INFO]${NC}  $*"; }
success() { echo -e "${GREEN}[OK]${NC}    $*"; }
warn()    { echo -e "${YELLOW}[WARN]${NC}  $*"; }
error()   { echo -e "${RED}[ERROR]${NC} $*" >&2; exit 1; }

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

# ── 参数 ──────────────────────────────────────────────────────────────────────
REGISTRY="${REGISTRY:-}"
IMAGE_NAME="${1:-${IMAGE_NAME:-finclaw}}"
IMAGE_TAG="${2:-${IMAGE_TAG:-latest}}"
PULL_IMAGES="${PULL_IMAGES:-true}"

if [[ -n "$REGISTRY" ]]; then
  BACKEND_IMAGE="${REGISTRY}/${IMAGE_NAME}-backend:${IMAGE_TAG}"
  FRONTEND_IMAGE="${REGISTRY}/${IMAGE_NAME}-frontend:${IMAGE_TAG}"
else
  BACKEND_IMAGE="${IMAGE_NAME}-backend:${IMAGE_TAG}"
  FRONTEND_IMAGE="${IMAGE_NAME}-frontend:${IMAGE_TAG}"
fi

info "部署目录:    $PROJECT_ROOT"
info "Backend  镜像: $BACKEND_IMAGE"
info "Frontend 镜像: $FRONTEND_IMAGE"
echo ""

# ── 检查 .env 文件 ────────────────────────────────────────────────────────────
if [[ ! -f "$PROJECT_ROOT/.env" ]]; then
  if [[ -f "$PROJECT_ROOT/env.example" ]]; then
    warn ".env 文件不存在，从 env.example 复制..."
    cp "$PROJECT_ROOT/env.example" "$PROJECT_ROOT/.env"
    warn "请编辑 $PROJECT_ROOT/.env 填写 API 密钥后重新运行"
    exit 1
  else
    error ".env 文件不存在，请先创建并填写 API 密钥"
  fi
fi

# ── 拉取镜像（可选）──────────────────────────────────────────────────────────
if [[ "$PULL_IMAGES" == "true" && -n "$REGISTRY" ]]; then
  info "从仓库拉取最新镜像..."
  docker pull "$BACKEND_IMAGE"
  docker pull "$FRONTEND_IMAGE"
  success "镜像拉取完成"
  echo ""
fi

# ── 验证镜像存在 ──────────────────────────────────────────────────────────────
if ! docker image inspect "$BACKEND_IMAGE" &>/dev/null; then
  error "Backend 镜像不存在: $BACKEND_IMAGE\n请先运行 build-and-push.sh 或 docker load 导入镜像"
fi
if ! docker image inspect "$FRONTEND_IMAGE" &>/dev/null; then
  error "Frontend 镜像不存在: $FRONTEND_IMAGE\n请先运行 build-and-push.sh 或 docker load 导入镜像"
fi

# ── 停止旧容器 ────────────────────────────────────────────────────────────────
info "停止旧容器（如有）..."
cd "$PROJECT_ROOT"
BACKEND_IMAGE="$BACKEND_IMAGE" FRONTEND_IMAGE="$FRONTEND_IMAGE" \
  docker compose down --remove-orphans 2>/dev/null || true
success "旧容器已停止"

# ── 启动新容器 ────────────────────────────────────────────────────────────────
info "启动服务..."
BACKEND_IMAGE="$BACKEND_IMAGE" FRONTEND_IMAGE="$FRONTEND_IMAGE" \
  docker compose up -d

echo ""
success "服务已启动！"
echo ""
info "查看运行状态："
docker compose ps
echo ""
info "查看日志："
echo "  docker compose logs -f backend"
echo "  docker compose logs -f frontend"
