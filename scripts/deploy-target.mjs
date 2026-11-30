// 部署主机不写进公开仓库。
// 优先环境变量 DEPLOY_HOST，其次本地私有文件 ~/.config/changminglou/deploy-host。
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export function deployHost() {
  if (process.env.DEPLOY_HOST) return process.env.DEPLOY_HOST.trim();
  const file = join(homedir(), '.config', 'changminglou', 'deploy-host');
  if (existsSync(file)) {
    const value = readFileSync(file, 'utf8').trim();
    if (value) return value;
  }
  throw new Error(
    '没有配置部署主机：设置 DEPLOY_HOST，或写入 ~/.config/changminglou/deploy-host（例如 root@your-host）'
  );
}
