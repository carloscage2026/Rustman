/**
 * What a scheduled run tells people: when it notifies, the summary text
 * (name, pass rate, the first failed steps, time; never bodies or
 * secrets), and webhook requests for the presets (generic JSON, Feishu and
 * DingTalk with optional signing, WeCom, Slack).
 */

import { CryptoJS } from "../engine/cryptoShim";
import type { RunReport, StepResult } from "../testing/types";
import { passRate } from "../testing/runner";
import type { NotifyWhen, ScheduleRunStatus, WebhookConfig } from "./types";

export interface RunSummary {
  scheduleName: string;
  sourceName: string;
  status: ScheduleRunStatus;
  passRate: number | null;
  steps: number;
  failedSteps: number;
  /** The first failed or errored steps: name and why. */
  failures: { name: string; message: string }[];
  durationMs: number;
  startedAt: number;
  reportId: string | null;
  reason?: string;
}

const FAILING: ReadonlySet<ScheduleRunStatus> = new Set(["failed", "error"]);

export function shouldNotify(
  when: NotifyWhen,
  status: ScheduleRunStatus,
  previous: ScheduleRunStatus | null,
): boolean {
  switch (when) {
    case "never":
      return false;
    case "always":
      return true;
    case "failure":
      return FAILING.has(status);
    case "recovery":
      return status === "passed" && previous !== null && FAILING.has(previous);
  }
}

export function summarizeRun(
  scheduleName: string,
  report: RunReport,
  failedSteps: StepResult[],
): RunSummary {
  return {
    scheduleName,
    sourceName: report.sourceName,
    status: report.status,
    passRate: passRate(report.totals),
    steps: report.totals.steps,
    failedSteps: report.totals.failed + report.totals.errors,
    failures: failedSteps.slice(0, 5).map((s) => ({
      name: s.path.join(" / ") || s.name,
      message:
        s.errorMessage ??
        s.tests.find((t) => !t.passed && !t.skipped)?.name ??
        s.scriptErrors[0]?.message ??
        s.outcome,
    })),
    durationMs: Math.max(0, (report.finishedAt ?? report.startedAt) - report.startedAt),
    startedAt: report.startedAt,
    reportId: report.id,
    ...(report.stopReason ? { reason: report.stopReason } : {}),
  };
}

function seconds(ms: number): string {
  return ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms / 60_000)} min`;
}

export function summaryTitle(s: RunSummary): string {
  return `${s.scheduleName}: ${s.status}`;
}

/** A few lines for notifications and chat messages. */
export function summaryText(s: RunSummary): string {
  const head =
    s.status === "missed" || s.status === "skipped"
      ? `${s.scheduleName} (${s.sourceName}) was ${s.status}${s.reason ? `: ${s.reason}` : "."}`
      : `${s.scheduleName} (${s.sourceName}) ${s.status}` +
        (s.passRate === null ? "" : ` · ${s.passRate}% passed`) +
        (s.failedSteps > 0 ? ` · ${s.failedSteps} of ${s.steps} steps failed` : ` · ${s.steps} steps`) +
        ` · ${seconds(s.durationMs)}`;
  const lines = s.failures.map((f) => `✗ ${f.name}: ${f.message.slice(0, 160)}`);
  return [head, ...lines].join("\n");
}

export interface WebhookRequest {
  url: string;
  headers: Record<string, string>;
  body: string;
}

function hmacBase64(message: string, key: string): string {
  return CryptoJS.HmacSHA256(message, key).toString(CryptoJS.enc.Base64);
}

/** Feishu custom bot signing: HMAC-SHA256 keyed with `timestamp + "\n" + secret` over nothing. */
export function feishuSign(timestampSeconds: number, secret: string): string {
  return hmacBase64("", `${timestampSeconds}\n${secret}`);
}

/** DingTalk custom robot signing: HMAC-SHA256 of `timestamp + "\n" + secret` keyed with the secret. */
export function dingtalkSign(timestampMs: number, secret: string): string {
  return hmacBase64(`${timestampMs}\n${secret}`, secret);
}

export function buildWebhookRequest(hook: WebhookConfig, s: RunSummary, now: number): WebhookRequest {
  const text = `Rustman · ${summaryText(s)}`;
  const headers = { "Content-Type": "application/json" };
  const secret = hook.secret?.trim() ?? "";
  switch (hook.preset) {
    case "slack":
      return { url: hook.url, headers, body: JSON.stringify({ text }) };
    case "wecom":
      return { url: hook.url, headers, body: JSON.stringify({ msgtype: "text", text: { content: text } }) };
    case "feishu": {
      const body: Record<string, unknown> = { msg_type: "text", content: { text } };
      if (secret) {
        const timestamp = Math.floor(now / 1000);
        body.timestamp = String(timestamp);
        body.sign = feishuSign(timestamp, secret);
      }
      return { url: hook.url, headers, body: JSON.stringify(body) };
    }
    case "dingtalk": {
      let url = hook.url;
      if (secret) {
        const sep = url.includes("?") ? "&" : "?";
        url = `${url}${sep}timestamp=${now}&sign=${encodeURIComponent(dingtalkSign(now, secret))}`;
      }
      return { url, headers, body: JSON.stringify({ msgtype: "text", text: { content: text } }) };
    }
    case "generic":
      return {
        url: hook.url,
        headers,
        body: JSON.stringify({
          event: "rustman.scheduledRun",
          schedule: s.scheduleName,
          source: s.sourceName,
          status: s.status,
          passRate: s.passRate,
          steps: s.steps,
          failedSteps: s.failedSteps,
          failures: s.failures,
          durationMs: s.durationMs,
          startedAt: new Date(s.startedAt).toISOString(),
          reportId: s.reportId,
          ...(s.reason ? { reason: s.reason } : {}),
        }),
      };
  }
}

/** A webhook URL as the UI shows it: its origin and the last four characters. */
export function maskWebhookUrl(url: string): string {
  const trimmed = url.trim();
  if (!trimmed) return "";
  const m = /^([a-z][a-z0-9+.-]*:\/\/[^/?#]+)/i.exec(trimmed);
  const origin = m ? m[1] : "";
  const tail = trimmed.slice(-4);
  return `${origin}/…${tail}`;
}
