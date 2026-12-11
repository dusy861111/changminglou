// 发布前脱敏：只拦高置信度的密钥样式，不做泛化审查。
// 命中的内容在入库和进楼志之前替换为 [REDACTED]，原文不会留下。
const REDACTED = '[REDACTED]';

const PATTERNS = [
  /sk-(?:ant-)?[A-Za-z0-9_-]{20,}/g,
  /AKIA[0-9A-Z]{16}/g,
  /ghp_[A-Za-z0-9]{30,}/g,
  /github_pat_[A-Za-z0-9_]{30,}/g,
  /xox[baprs]-[A-Za-z0-9-]{10,}/g,
  /AIza[0-9A-Za-z_-]{35}/g,
  /eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g,
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g,
  /Bearer\s+[A-Za-z0-9._~+/-]{20,}=*/g,
  /((?:api[_-]?key|secret[_-]?key|access[_-]?token|auth[_-]?token|password)\s*[:=]\s*)['"]?[A-Za-z0-9_./+=-]{20,}['"]?/gi,
  /[?&](?:token|key|secret|api_key|access_token)=[A-Za-z0-9._~%+/-]{20,}/gi
];

export function redactSecrets(input) {
  let text = String(input ?? '');
  let count = 0;
  for (const pattern of PATTERNS) {
    text = text.replace(pattern, (match, prefix) => {
      count += 1;
      // 带标签的规则保留 “password: ” 这种前缀，只吞掉值。
      return typeof prefix === 'string' && prefix
        ? `${prefix}${REDACTED}`
        : REDACTED;
    });
  }
  return { text, count };
}
