#!/bin/bash
# ============================================================
# 看电视 - Oracle Cloud 免费服务器部署脚本
# 用途：部署分片中转代理服务（/api/seg）
# 用法：在 Oracle Cloud 实例上执行  bash deploy-oracle.sh
# ============================================================
set -e

APP_DIR="$HOME/kan-tv"
PORT=8000
NODE_VERSION="20"

echo "===== 1. 安装 Node.js $NODE_VERSION ====="
if ! command -v node &>/dev/null; then
  curl -fsSL "https://deb.nodesource.com/setup_${NODE_VERSION}.x" | sudo -E bash -
  sudo apt-get install -y nodejs
fi
node -v
npm -v

echo "===== 2. 安装 pm2（进程守护）====="
sudo npm install -g pm2

echo "===== 3. 拉取/更新代码 ====="
if [ -d "$APP_DIR" ]; then
  cd "$APP_DIR"
  git pull
else
  # 改成你的 GitHub 仓库地址
  git clone https://github.com/lxq124412/kan-tv.git "$APP_DIR"
  cd "$APP_DIR"
fi

echo "===== 4. 配置环境变量 ====="
# AUTH_OFF=1 关闭登录（这台机器只做分片代理，不需要登录）
# 如果需要登录保护，去掉 AUTH_OFF 并设置 ADMIN_PASS
cat > "$APP_DIR/.env" << 'EOF'
PORT=8000
AUTH_OFF=1
EOF

echo "===== 5. 启动服务（精简版代理，只做 /api/seg 中转）====="
pm2 delete kan-tv-proxy 2>/dev/null || true
pm2 start proxy-server.js --name kan-tv-proxy --cwd "$APP_DIR"
pm2 save
pm2 startup | tail -1 | bash

echo "===== 6. 开放防火墙端口 ====="
# Oracle Cloud Ubuntu 默认用 ufw
sudo ufw allow $PORT/tcp 2>/dev/null || true
# Oracle Linux 用 firewalld
sudo firewall-cmd --permanent --add-port=$PORT/tcp 2>/dev/null || true
sudo firewall-cmd --reload 2>/dev/null || true

echo ""
echo "===== 部署完成 ====="
echo "服务地址: http://$(curl -s ifconfig.me):$PORT"
echo "测试接口: curl http://localhost:$PORT/api/health"
echo ""
echo "前端配置：在浏览器控制台执行"
echo "  localStorage.setItem('tv_seg_proxy', 'http://你的服务器IP:$PORT')"
echo "然后刷新页面即可走中转加速"
