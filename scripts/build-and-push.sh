#!/usr/bin/env bash
# ── scripts/build-and-push.sh ─────────────────────────────────────────────────
# 在本地构建 Docker 镜像并推送到远程服务器（或镜像仓库）
# 用法：
#   bash scripts/build-and-push.sh                        # 使用默认镜像名
#   bash scripts/build-and-push.sh myrepo/finclaw 1.0.0  # 自定义仓库和标签
#   REGISTRY=registry.cn-hangzhou.aliyuncs.com/myns bash scripts/build-and-push.sh
#
# 环境变量（可在 .env 或 shell 中设置）：
#   REGISTRY      镜像仓库前缀，默认为空（本地镜像名）
#   IMAGE_NAME    镜像名，默认 finclaw
#   IMAGE_TAG     镜像标签，默认从 package.json 读取版本号
#   SERVER_HOST   远程服务器地址（用于 docker save + scp 方式，可选）
#   SERVER_USER   远程服务器用户名，默认 root
#   SERVER_PATH   远程服务器存放 tar 的路径，默认 /tmp
# ─────────────────────────────────────────────────────────────────────────────

set -euo pipefail

# ── 颜色输出 ──────────────────────────────────────────────────────────────────
RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; CYAN='\033[0;36m'; NC='\033[0m'
info()    { echo -e "${CYAN}[INFO]${NC}  $*"; }
success() { echo -e "${GREEN}[OK]${NC}    $*"; }
warn()    { echo -e "${YELLOW}[WARN]${NC}  $*"; }
error()   { echo -e "${RED}[ERROR]${NC} $*" >&2; exit 1; }

# ── 读取版本号 ────────────────────────────────────────────────────────────────
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

PKG_VERSION=$(node -p "require('$PROJECT_ROOT/package.json').version" 2>/dev/null \
  || python3 -c "import json; print(json.load(open('$PROJECT_ROOT/package.json'))['version'])" 2>/dev/null \
  || echo "latest")

# ── 参数 / 环境变量 ───────────────────────────────────────────────────────────
REGISTRY="${REGISTRY:-}"
IMAGE_NAME="${1:-${IMAGE_NAME:-finclaw}}"
IMAGE_TAG="${2:-${IMAGE_TAG:-$PKG_VERSION}}"
SERVER_HOST="${SERVER_HOST:-}"
SERVER_USER="${SERVER_USER:-root}"
SERVER_PATH="${SERVER_PATH:-/tmp}"

# 完整镜像名
if [[ -n "$REGISTRY" ]]; then
  BACKEND_IMAGE="${REGISTRY}/${IMAGE_NAME}-backend:${IMAGE_TAG}"
  FRONTEND_IMAGE="${REGISTRY}/${IMAGE_NAME}-frontend:${IMAGE_TAG}"
else
  BACKEND_IMAGE="${IMAGE_NAME}-backend:${IMAGE_TAG}"
  FRONTEND_IMAGE="${IMAGE_NAME}-frontend:${IMAGE_TAG}"
fi

info "项目根目录: $PROJECT_ROOT"
info "Backend  镜像: $BACKEND_IMAGE"
info "Frontend 镜像: $FRONTEND_IMAGE"
echo ""

# ── 构建镜像 ──────────────────────────────────────────────────────────────────
info "开始构建 Backend 镜像..."
docker build \
  --platform linux/amd64 \
  -f "$PROJECT_ROOT/Dockerfile.backend" \
  -t "$BACKEND_IMAGE" \
  "$PROJECT_ROOT"
success "Backend 镜像构建完成"

info "开始构建 Frontend 镜像..."
docker build \
  --platform linux/amd64 \
  -f "$PROJECT_ROOT/Dockerfile.frontend" \
  -t "$FRONTEND_IMAGE" \
  "$PROJECT_ROOT"
success "Frontend 镜像构建完成"

echo ""

# ── 推送方式选择 ──────────────────────────────────────────────────────────────
if [[ -n "$REGISTRY" ]]; then
  # ── 方式 A：推送到镜像仓库（Docker Hub / 阿里云 / 腾讯云等）────────────────
  info "推送镜像到仓库: $REGISTRY"
  docker push "$BACKEND_IMAGE"
  docker push "$FRONTEND_IMAGE"
  success "镜像已推送到仓库"
  echo ""
  echo -e "${GREEN}服务器端部署命令：${NC}"
  echo "  docker pull $BACKEND_IMAGE"
  echo "  docker pull $FRONTEND_IMAGE"
  echo "  # 或直接运行："
  echo "  BACKEND_IMAGE=$BACKEND_IMAGE FRONTEND_IMAGE=$FRONTEND_IMAGE docker compose up -d"

elif [[ -n "$SERVER_HOST" ]]; then
  # ── 方式 B：打包成 tar 通过 scp 传输到服务器 ─────────────────────────────
  TAR_BACKEND="/tmp/finclaw-backend-${IMAGE_TAG}.tar"
  TAR_FRONTEND="/tmp/finclaw-frontend-${IMAGE_TAG}.tar"

  info "导出 Backend 镜像到 $TAR_BACKEND ..."
  docker save "$BACKEND_IMAGE" -o "$TAR_BACKEND"
  success "Backend 镜像已导出 ($(du -sh "$TAR_BACKEND" | cut -f1))"

  info "导出 Frontend 镜像到 $TAR_FRONTEND ..."
  docker save "$FRONTEND_IMAGE" -o "$TAR_FRONTEND"
  success "Frontend 镜像已导出 ($(du -sh "$TAR_FRONTEND" | cut -f1))"

  echo ""
  info "上传镜像到服务器 ${SERVER_USER}@${SERVER_HOST}:${SERVER_PATH} ..."
  scp "$TAR_BACKEND"  "${SERVER_USER}@${SERVER_HOST}:${SERVER_PATH}/"
  scp "$TAR_FRONTEND" "${SERVER_USER}@${SERVER_HOST}:${SERVER_PATH}/"
  success "镜像已上传到服务器"

  echo ""
  info "在服务器上加载镜像..."
  ssh "${SERVER_USER}@${SERVER_HOST}" bash <<EOF
set -e
echo "加载 Backend 镜像..."
docker load -i ${SERVER_PATH}/finclaw-backend-${IMAGE_TAG}.tar
echo "加载 Frontend 镜像..."
docker load -i ${SERVER_PATH}/finclaw-frontend-${IMAGE_TAG}.tar
echo "清理临时文件..."
rm -f ${SERVER_PATH}/finclaw-backend-${IMAGE_TAG}.tar ${SERVER_PATH}/finclaw-frontend-${IMAGE_TAG}.tar
echo "镜像加载完成"
docker images | grep finclaw
EOF
  success "服务器镜像加载完成"

  # 清理本地临时 tar
  rm -f "$TAR_BACKEND" "$TAR_FRONTEND"

  echo ""
  echo -e "${GREEN}服务器端部署命令：${NC}"
  echo "  ssh ${SERVER_USER}@${SERVER_HOST}"
  echo "  cd /path/to/project && bash scripts/deploy.sh"

else
  # ── 方式 C：仅本地构建，输出 tar 文件供手动传输 ──────────────────────────
  TAR_BACKEND="$PROJECT_ROOT/finclaw-backend-${IMAGE_TAG}.tar"
  TAR_FRONTEND="$PROJECT_ROOT/finclaw-frontend-${IMAGE_TAG}.tar"

  warn "未设置 REGISTRY 或 SERVER_HOST，将镜像导出为 tar 文件"
  info "导出 Backend 镜像..."
  docker save "$BACKEND_IMAGE" -o "$TAR_BACKEND"
  success "已导出: $TAR_BACKEND ($(du -sh "$TAR_BACKEND" | cut -f1))"

  info "导出 Frontend 镜像..."
  docker save "$FRONTEND_IMAGE" -o "$TAR_FRONTEND"
  success "已导出: $TAR_FRONTEND ($(du -sh "$TAR_FRONTEND" | cut -f1))"

  echo ""
  echo -e "${GREEN}手动传输到服务器后，执行：${NC}"
  echo "  docker load -i finclaw-backend-${IMAGE_TAG}.tar"
  echo "  docker load -i finclaw-frontend-${IMAGE_TAG}.tar"
  echo "  bash scripts/deploy.sh"
fi

echo ""
success "全部完成！"
