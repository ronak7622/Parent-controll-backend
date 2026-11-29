import nodemailer from 'nodemailer';
import { config } from '../config/env';

const WINDOW_MS = 5 * 60 * 1000; // 5-minute rolling window
const ALERT_THRESHOLD = 5; // trigger alert when >= 5 failures in 5 mins
const ALERT_COOLDOWN_MS = 15 * 60 * 1000; // max 1 alert per 15 mins

const failureTimestamps: number[] = [];
let totalFailuresSinceBoot = 0;
let consecutiveFailures = 0;
let lastFailureAt: string | null = null;
let lastErrorMessage: string | null = null;
let lastAlertSentAt = 0;

const pruneWindow = (now: number) => {
  while (failureTimestamps.length > 0 && now - failureTimestamps[0] > WINDOW_MS) {
    failureTimestamps.shift();
  }
};

export const recordR2Success = () => {
  consecutiveFailures = 0;
};

export const recordR2Failure = (operation: string, errorMessage: string) => {
  const now = Date.now();
  failureTimestamps.push(now);
  pruneWindow(now);

  totalFailuresSinceBoot += 1;
  consecutiveFailures += 1;
  lastFailureAt = new Date(now).toISOString();
  lastErrorMessage = `[${operation}] ${errorMessage}`.slice(0, 300);

  if (failureTimestamps.length >= ALERT_THRESHOLD && now - lastAlertSentAt >= ALERT_COOLDOWN_MS) {
    lastAlertSentAt = now;
    void dispatchAdminAlert(failureTimestamps.length, consecutiveFailures, lastErrorMessage);
  }
};

export const getR2HealthMetrics = () => {
  const now = Date.now();
  pruneWindow(now);
  return {
    status: failureTimestamps.length >= ALERT_THRESHOLD ? 'degraded' : 'healthy',
    failuresLast5m: failureTimestamps.length,
    consecutiveFailures,
    totalFailuresSinceBoot,
    lastFailureAt,
    lastErrorMessage,
  };
};

async function dispatchAdminAlert(failuresLast5m: number, streak: number, lastErr: string) {
  const subject = `[R2 Storage Alert] ${failuresLast5m} R2 503 failures in last 5 mins`;
  const textBody = [
    '🚨 Cloudflare R2 Storage Alert (503 Service Unavailable)',
    `Failures (last 5 mins): ${failuresLast5m}`,
    `Consecutive failures: ${streak}`,
    `Last error: ${lastErr}`,
    `Timestamp: ${new Date().toISOString()}`,
    'Action: Child devices are safely queuing media locally with backoff. Check R2 credentials, bucket status, or Cloudflare status.',
  ].join('\n');

  console.error(`[R2-CRITICAL-ALERT] ${subject} | ${lastErr}`);

  // 1. Optional Webhook (Slack / Discord / Telegram bridge / custom)
  const webhookUrl = (process.env.ADMIN_ALERT_WEBHOOK_URL || '').trim();
  if (webhookUrl) {
    try {
      await fetch(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: textBody,
          content: textBody,
          subject,
          failuresLast5m,
          consecutiveFailures: streak,
          lastError: lastErr,
        }),
      });
    } catch (err: any) {
      console.warn('[R2-ALERT-WEBHOOK-ERROR]', err?.message || err);
    }
  }

  // 2. Optional Admin Email via existing SMTP config
  const recipient = (process.env.ADMIN_ALERT_EMAIL || config.smtp.user || '').trim();
  if (config.smtp.host && config.smtp.user && config.smtp.pass && recipient) {
    try {
      const transporter = nodemailer.createTransport({
        host: config.smtp.host,
        port: config.smtp.port,
        secure: config.smtp.port === 465,
        auth: {
          user: config.smtp.user,
          pass: config.smtp.pass,
        },
      });
      await transporter.sendMail({
        from: config.smtp.from,
        to: recipient,
        subject,
        text: textBody,
      });
    } catch (err: any) {
      console.warn('[R2-ALERT-EMAIL-ERROR]', err?.message || err);
    }
  }
}
