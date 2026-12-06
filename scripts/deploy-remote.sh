#!/bin/zsh
# 部署到云服务器：本地测试 → 从 git 提交导出 → 同步 → 重启 → 公网冒烟 → 记录版本
# 用法：./scripts/deploy-remote.sh                      # 部署当前 HEAD
#      DEPLOY_TAG=v0.3.1 ./scripts/deploy-remote.sh     # 验证通过后再打 tag，记录里先写 tag 名
#      DEPLOY_REF=v0.3.1 ./scripts/deploy-remote.sh     # 部署指定提交/tag
set -euo pipefail
cd "$(dirname "$0")/.."
SSH_KEY="$HOME/.ssh/cm_ed25519"
KNOWN_HOSTS="$HOME/.ssh/known_hosts"
HOST="${DEPLOY_HOST:-$(cat "$HOME/.config/changminglou/deploy-host" 2>/dev/null || true)}"
if [ -z "$HOST" ]; then
  echo '没有配置部署主机：设置 DEPLOY_HOST，或写入 ~/.config/changminglou/deploy-host（例如 root@your-host）' >&2
  exit 1
fi
DIR="/opt/changminglou"
REF="${DEPLOY_REF:-HEAD}"
COMMIT="$(git rev-parse --verify "$REF^{commit}")"
SHORT="$(git rev-parse --short "$COMMIT")"
TAG="${DEPLOY_TAG:-$(git describe --tags --exact-match "$COMMIT" 2>/dev/null || true)}"
VERSION="$(node -p "require('./package.json').version")"
DEPLOYED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
HEALTH_URL="${HEALTH_URL:-https://app.changminglou.xyz/health}"

ssh_cmd() {
  ssh -i "$SSH_KEY" -o BatchMode=yes -o UserKnownHostsFile="$KNOWN_HOSTS" "$@"
}

echo "[0/6] 准备部署 $REF ($SHORT${TAG:+, $TAG}) v$VERSION"
if [ -n "$(git status --porcelain -- src public package.json)" ]; then
  echo '⚠️  src/、public/ 或 package.json 有未提交改动；本次只部署 git 提交里的内容：' >&2
  git status --porcelain -- src public package.json >&2
fi

echo '[1/6] 本地检查 + 预发快照 + 部署前冷备'
npm run check
if [ "${SKIP_STAGING:-0}" != "1" ]; then
  npm run check:staging
fi
if [ "${SKIP_BACKUP:-0}" != "1" ]; then
  node scripts/daily-backup.mjs
fi

echo '[2/6] 从 git 提交导出代码'
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
# mktemp 默认 700；rsync -a 会把这个权限带到目标根目录，服务用户会进不去
chmod 755 "$TMP"
git archive --format=tar "$COMMIT" | tar -xf - -C "$TMP"
if [ ! -f "$TMP/src/server.mjs" ]; then
  echo '导出内容不完整：缺少 src/server.mjs' >&2
  exit 1
fi
# 收款码不进仓库，部署时从本机带上；换部署机时必须单独准备
if [ ! -f public/lamp-qr.png ]; then
  echo '缺少 public/lamp-qr.png（收款码不进仓库，部署机需单独提供）' >&2
  exit 1
fi
cp public/lamp-qr.png "$TMP/public/lamp-qr.png"

echo '[3/6] 同步代码并写入待验证版本记录'
rsync -az -e "ssh -i $SSH_KEY -o BatchMode=yes -o UserKnownHostsFile=$KNOWN_HOSTS" \
  --exclude node_modules --exclude data --exclude promo --exclude .github \
  --exclude .env \
  "$TMP/" "$HOST:$DIR/"
DEPLOY_JSON="{\"commit\":\"$COMMIT\",\"tag\":\"${TAG:-}\",\"version\":\"$VERSION\",\"deployed_at\":\"$DEPLOYED_AT\",\"verified\":false}"
printf '%s\n' "$DEPLOY_JSON" | ssh_cmd "$HOST" \
  "cat > $DIR/data/deploy.json.tmp && mv $DIR/data/deploy.json.tmp $DIR/data/deploy.json && chown cml-app:cml-app $DIR/data/deploy.json"

echo '[4/6] 安装依赖并重启'
ssh_cmd "$HOST" \
  "chmod 755 $DIR && cd $DIR && npm ci --no-audit --no-fund >/dev/null && \
   if id cml-app >/dev/null 2>&1; then \
     chown -R cml-app:cml-app $DIR/data; \
     if [ -f $DIR/.env ]; then chown cml-app:cml-app $DIR/.env; fi; \
   fi && \
   if systemctl cat changminglou-egress.service >/dev/null 2>&1; then \
     install -m 700 $DIR/scripts/server-egress.sh /usr/local/sbin/changminglou-egress.sh; \
     systemctl restart changminglou-egress.service; \
   fi && systemctl restart changminglou && sleep 2 && systemctl is-active changminglou"

echo '[5/6] 公网冒烟'
node scripts/smoke-public.mjs

echo '[6/6] 标记已验证并核对线上版本'
VERIFIED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
DEPLOY_JSON="{\"commit\":\"$COMMIT\",\"tag\":\"${TAG:-}\",\"version\":\"$VERSION\",\"deployed_at\":\"$DEPLOYED_AT\",\"verified\":true,\"verified_at\":\"$VERIFIED_AT\"}"
printf '%s\n' "$DEPLOY_JSON" | ssh_cmd "$HOST" \
  "cat > $DIR/data/deploy.json.tmp && mv $DIR/data/deploy.json.tmp $DIR/data/deploy.json && chown cml-app:cml-app $DIR/data/deploy.json"
HEALTH="$(curl -fsS "${HEALTH_URL}?ts=$(date +%s)")"
node -e '
const health = JSON.parse(process.argv[1]);
const commit = process.argv[2];
const version = process.argv[3];
if (!health.deploy || health.deploy.commit !== commit || health.deploy.verified !== true) {
  console.error("健康检查里的部署记录与本次提交不一致：", health.deploy);
  process.exit(1);
}
if (health.version !== version) {
  console.error(`线上版本 ${health.version} 与期望 ${version} 不一致`);
  process.exit(1);
}
console.log(`线上版本确认：v${health.version} ${health.deploy.tag || health.deploy.commit.slice(0, 7)}`);
' "$HEALTH" "$COMMIT" "$VERSION"
echo "部署完成 ✅  $SHORT ${TAG:-} v$VERSION"
