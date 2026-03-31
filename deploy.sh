#!/usr/bin/env bash
set -euo pipefail

# ── Config ──────────────────────────────────────────────────────────
EC2_HOST="3.95.154.18"
EC2_USER="ec2-user"
SSH_KEY="$HOME/sente-labs/game-review/sente-games.pem"
REMOTE_DIR="/home/ec2-user/whatsapp-bot"
LOCAL_DIR="$(cd "$(dirname "$0")" && pwd)"

SSH_OPTS="-o StrictHostKeyChecking=no -o ConnectTimeout=10 -i $SSH_KEY"
SSH="ssh $SSH_OPTS $EC2_USER@$EC2_HOST"
SCP="scp $SSH_OPTS"

# ── Flags ───────────────────────────────────────────────────────────
FULL=false
for arg in "$@"; do
  case $arg in
    --full) FULL=true ;;
    --help|-h)
      echo "Usage: ./deploy.sh [--full]"
      echo ""
      echo "  Default:  Deploy code only (src, package.json, configs)."
      echo "            Preserves auth_state/ and data/ on the server."
      echo ""
      echo "  --full:   Also upload auth_state/ and data/ (first deploy"
      echo "            or when you need to sync session/history)."
      exit 0
      ;;
    *) echo "Unknown flag: $arg"; exit 1 ;;
  esac
done

# ── Pull latest (bot merges PRs to main) ───────────────────────────
echo "▸ Pulling latest from git..."
cd "$LOCAL_DIR"
git pull --ff-only origin main 2>/dev/null || echo "  (skipped — not a git repo or no remote)"

# ── Build locally ───────────────────────────────────────────────────
echo "▸ Building TypeScript..."
npx tsc

# ── Bundle ──────────────────────────────────────────────────────────
echo "▸ Creating archive..."
ARCHIVE="/tmp/whatsapp-bot-deploy.tar.gz"

# Always include code + compiled output (NOT .env — preserve server config)
TAR_INCLUDES=(
  src/ dist/ package.json package-lock.json tsconfig.json
  ecosystem.config.cjs .env.example
)

if $FULL; then
  echo "  (full deploy — including .env, auth_state/ and data/)"
  TAR_INCLUDES+=(.env auth_state/ data/)
fi

tar czf "$ARCHIVE" \
  --exclude='node_modules' \
  --exclude='.claude' \
  --exclude='logs' \
  "${TAR_INCLUDES[@]}"

SIZE=$(du -h "$ARCHIVE" | cut -f1)
echo "  Archive: $SIZE"

# ── Upload ──────────────────────────────────────────────────────────
echo "▸ Uploading to $EC2_HOST..."
$SCP "$ARCHIVE" "$EC2_USER@$EC2_HOST:/tmp/whatsapp-bot-deploy.tar.gz"

# ── Remote: extract, install, restart ───────────────────────────────
echo "▸ Deploying on EC2..."
$SSH << 'REMOTE_SCRIPT'
set -euo pipefail

APP_DIR="/home/ec2-user/whatsapp-bot"
mkdir -p "$APP_DIR"
cd "$APP_DIR"

# Extract (won't overwrite auth_state/data if not in archive)
tar xzf /tmp/whatsapp-bot-deploy.tar.gz
rm /tmp/whatsapp-bot-deploy.tar.gz

# Create runtime dirs
mkdir -p data/memory logs

# Install/update deps (include devDeps so code-modifier can run `npx tsc`)
npm ci --ignore-scripts 2>&1 | tail -1

# Install yarn + pm2 if missing
if ! command -v yarn &>/dev/null; then
  echo "▸ Installing yarn..."
  sudo npm install -g yarn
fi
if ! command -v pm2 &>/dev/null; then
  echo "▸ Installing pm2..."
  sudo npm install -g pm2
  pm2 startup systemd -u ec2-user --hp /home/ec2-user 2>&1 | grep "sudo" | bash || true
fi

# Restart (or start) the app
if pm2 describe whatsapp-bot &>/dev/null; then
  pm2 restart ecosystem.config.cjs
else
  pm2 start ecosystem.config.cjs
fi
pm2 save

echo ""
echo "✓ Deployed. Status:"
pm2 list
REMOTE_SCRIPT

echo ""
echo "✓ Deploy complete!"
echo "  Logs:   ssh -i $SSH_KEY $EC2_USER@$EC2_HOST 'pm2 logs whatsapp-bot'"
echo "  Status: ssh -i $SSH_KEY $EC2_USER@$EC2_HOST 'pm2 status'"
