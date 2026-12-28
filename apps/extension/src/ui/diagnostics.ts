/**
 * Shared local-only diagnostic export helpers for extension pages (Settings & Dashboard).
 * Uses standard browser Clipboard and Blob download APIs — no new Chrome permissions and no network requests.
 */
import type { BgResponse, DiagnosticReport } from '@viddock/shared';
import { formatDiagnosticReportJson } from '@viddock/shared';

export async function fetchDiagnosticReport(taskId?: string): Promise<DiagnosticReport> {
  const res = await chrome.runtime.sendMessage<unknown, BgResponse<DiagnosticReport>>({
    type: 'getDiagnosticReport',
    ...(taskId ? { taskId } : {}),
  });
  if (!res || !res.ok || !res.data) {
    throw new Error(res && !res.ok && res.error ? res.error : 'Could not build diagnostic report.');
  }
  return res.data;
}

export function buildDiagnosticFilename(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const time = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `viddock-diagnostics-${date}-${time}.json`;
}

export async function copyDiagnosticText(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    await navigator.clipboard.writeText(text);
    return true;
  }
  return false;
}

export function downloadDiagnosticJson(reportOrJson: DiagnosticReport | string, filename?: string): string {
  const json = typeof reportOrJson === 'string' ? reportOrJson : formatDiagnosticReportJson(reportOrJson);
  const name = filename || buildDiagnosticFilename();
  const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  try {
    const link = document.createElement('a');
    link.href = url;
    link.download = name;
    link.style.display = 'none';
    document.body?.appendChild?.(link);
    link.click();
    link.remove?.();
  } finally {
    setTimeout(() => {
      try {
        URL.revokeObjectURL(url);
      } catch {}
    }, 1000);
  }
  return name;
}
