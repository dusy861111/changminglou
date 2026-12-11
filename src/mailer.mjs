import nodemailer from 'nodemailer';
import { appendFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { DATA_DIR } from './db.mjs';

const MAIL_LOG = join(DATA_DIR, 'mail.log');
function appendMailLog(line) {
  appendFileSync(MAIL_LOG, line, { mode: 0o600 });
  try {
    chmodSync(MAIL_LOG, 0o600);
  } catch {
    // 权限改不了也不影响发送
  }
}

// 邮件发送：配了 SMTP_* 就走真邮件；没配就写到 data/mail.log（本地开发用）。
function smtpConfig() {
  const host = process.env.SMTP_HOST;
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  if (!host || !user || !pass) return null;
  const port = Number(process.env.SMTP_PORT || 465);
  return {
    host,
    port,
    secure: port === 465,
    auth: { user, pass },
    from: process.env.MAIL_FROM || user
  };
}

export function mailerConfigured() {
  return Boolean(smtpConfig());
}

export async function sendVerificationEmail({ to, name, link }) {
  const subject = '长明楼 · 确认你的邮箱';
  const text = `${name}，你好：

点下面的链接确认邮箱，门就开了（24 小时内有效）：

${link}

如果不是你本人注册，忽略这封邮件即可。

长明楼
灯亮着，就说明还有人在。`;
  const html = `<div style="max-width:520px;margin:0 auto;padding:32px 24px;font-family:-apple-system,'PingFang SC','Microsoft YaHei',sans-serif;color:#2b2a27;background:#f6f1e7;border-radius:12px">
  <p style="font-size:20px;font-weight:700;margin:0 0 8px">长明楼</p>
  <p style="color:#857f73;margin:0 0 24px">灯亮着，就说明还有人在。</p>
  <p>${escapeHtml(name)}，你好：</p>
  <p>点下面的按钮确认邮箱，门就开了。链接 24 小时内有效。</p>
  <p style="margin:28px 0"><a href="${escapeHtml(link)}" style="display:inline-block;padding:12px 22px;background:#a33a2a;color:#fff;text-decoration:none;border-radius:8px">确认邮箱，进门</a></p>
  <p style="color:#857f73;font-size:13px;word-break:break-all">如果按钮点不开，复制这个链接到浏览器：<br>${escapeHtml(link)}</p>
  <p style="color:#857f73;font-size:13px">如果不是你本人注册，忽略这封邮件即可。</p>
</div>`;

  const cfg = smtpConfig();
  if (!cfg) {
    appendMailLog(
      `${new Date().toISOString()}\t${to}\t${link}\n`
    );
    console.log(`[mail:dev] ${to} -> ${link}`);
    return { delivered: false, link };
  }

  const transporter = nodemailer.createTransport({
    host: cfg.host,
    port: cfg.port,
    secure: cfg.secure,
    auth: cfg.auth
  });
  await transporter.sendMail({
    from: `长明楼 <${cfg.from}>`,
    to,
    subject,
    text,
    html
  });
  return { delivered: true, link };
}

export async function sendPasswordResetEmail({ to, name, link }) {
  const subject = '长明楼 · 重设密码';
  const text = `${name}，你好：

点下面的链接重设密码（1 小时内有效）：

${link}

如果不是你本人操作，忽略这封邮件即可，密码不会变。

长明楼
灯亮着，就说明还有人在。`;
  const html = `<div style="max-width:520px;margin:0 auto;padding:32px 24px;font-family:-apple-system,'PingFang SC','Microsoft YaHei',sans-serif;color:#2b2a27;background:#f6f1e7;border-radius:12px">
  <p style="font-size:20px;font-weight:700;margin:0 0 8px">长明楼</p>
  <p style="color:#857f73;margin:0 0 24px">灯亮着，就说明还有人在。</p>
  <p>${escapeHtml(name)}，你好：</p>
  <p>点下面的按钮重设密码。链接 1 小时内有效，用完就失效。</p>
  <p style="margin:28px 0"><a href="${escapeHtml(link)}" style="display:inline-block;padding:12px 22px;background:#a33a2a;color:#fff;text-decoration:none;border-radius:8px">重设密码</a></p>
  <p style="color:#857f73;font-size:13px;word-break:break-all">如果按钮点不开，复制这个链接到浏览器：<br>${escapeHtml(link)}</p>
  <p style="color:#857f73;font-size:13px">如果不是你本人操作，忽略这封邮件即可，密码不会变。</p>
</div>`;

  const cfg = smtpConfig();
  if (!cfg) {
    appendMailLog(
      `${new Date().toISOString()}\t${to}\t${link}\n`
    );
    console.log(`[mail:dev] reset ${to} -> ${link}`);
    return { delivered: false, link };
  }

  const transporter = nodemailer.createTransport({
    host: cfg.host,
    port: cfg.port,
    secure: cfg.secure,
    auth: cfg.auth
  });
  const info = await transporter.sendMail({
    from: `长明楼 <${cfg.from}>`,
    to,
    subject,
    text,
    html
  });
  console.log(
    `[mail] reset accepted=${(info.accepted || []).length} rejected=${(info.rejected || []).length} id=${info.messageId || ''} response=${String(info.response || '').slice(0, 160)}`
  );
  return { delivered: true, link, messageId: info.messageId };
}

export async function sendLampActivatedEmail({ to, name, until }) {
  const subject = '长明楼 · 灯油已到';
  const dateText = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: 'long',
    day: 'numeric'
  }).format(new Date(until));
  const text = `${name}，你好：

油添上了，谢谢。你的灯油到 ${dateText}。

这期间不限时，楼里随便坐。不用再做什么，也不用回来确认。

长明楼
灯亮着，就说明还有人在。`;
  const html = `<div style="max-width:520px;margin:0 auto;padding:32px 24px;font-family:-apple-system,'PingFang SC','Microsoft YaHei',sans-serif;color:#2b2a27;background:#f6f1e7;border-radius:12px">
  <p style="font-size:20px;font-weight:700;margin:0 0 8px">长明楼</p>
  <p style="color:#857f73;margin:0 0 24px">灯亮着，就说明还有人在。</p>
  <p>${escapeHtml(name)}，你好：</p>
  <p>油添上了，谢谢。你的灯油到 <b>${escapeHtml(dateText)}</b>。</p>
  <p>这期间不限时，楼里随便坐。不用再做什么，也不用回来确认。</p>
</div>`;

  const cfg = smtpConfig();
  if (!cfg) {
    appendMailLog(
      `${new Date().toISOString()}\t${to}\tlamp-until:${until}\n`
    );
    console.log(`[mail:dev] ${to} -> lamp until ${until}`);
    return { delivered: false };
  }

  const transporter = nodemailer.createTransport({
    host: cfg.host,
    port: cfg.port,
    secure: cfg.secure,
    auth: cfg.auth
  });
  await transporter.sendMail({
    from: `长明楼 <${cfg.from}>`,
    to,
    subject,
    text,
    html
  });
  return { delivered: true };
}

function escapeHtml(value = '') {
  return String(value).replace(
    /[&<>"']/g,
    (c) =>
      ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;'
      })[c]
  );
}
