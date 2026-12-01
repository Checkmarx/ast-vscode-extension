import * as vscode from "vscode";

export const SEVERITY_THRESHOLD_SECTION = "Checkmarx";
export const SEVERITY_THRESHOLD_KEY = "Severity Threshold";
export const SEVERITY_THRESHOLD_SETTING = `${SEVERITY_THRESHOLD_SECTION}.${SEVERITY_THRESHOLD_KEY}`;
export const DEFAULT_SEVERITY_THRESHOLD = "High";

// Lower index = more severe
const SEVERITY_ORDER = ["critical", "high", "medium", "low", "informational"];

function severityRank(severity: string | undefined): number {
  const normalized = (severity ?? "").trim().toLowerCase();
  const alias = normalized === "info" ? "informational" : normalized;
  const rank = SEVERITY_ORDER.indexOf(alias);
  return rank === -1 ? SEVERITY_ORDER.length - 1 : rank;
}

export function getSeverityThreshold(): string {
  const value = vscode.workspace
    .getConfiguration(SEVERITY_THRESHOLD_SECTION)
    .get<string>(SEVERITY_THRESHOLD_KEY);
  return typeof value === "string" && SEVERITY_ORDER.includes(value.toLowerCase()) ? value : DEFAULT_SEVERITY_THRESHOLD;
}

/** True when `severity` is at or above `threshold`. Unrecognized severities count as Informational. */
export function meetsSeverityThreshold(severity: string | undefined, threshold: string | undefined): boolean {
  if (!threshold) {
    return true;
  }
  return severityRank(severity) <= severityRank(threshold);
}

export function filterBySeverity<T>(items: T[] | undefined, threshold: string | undefined, getSeverity: (item: T) => string | undefined): T[] {
  if (!Array.isArray(items)) {
    return items as unknown as T[];
  }
  return items.filter(item => meetsSeverityThreshold(getSeverity(item), threshold));
}

/**
 * Filters OSS / Containers results, whose status is the highest severity of their vulnerabilities.
 * Packages with a severity status below the threshold are dropped; the rest keep only qualifying vulnerabilities.
 * Malicious, OK and Unknown statuses are not severities and are kept as they are.
 */
export function filterPackageResultsBySeverity<T extends { status?: string; vulnerabilities?: Array<{ severity?: string }> }>(
  results: T[] | undefined,
  threshold: string | undefined
): T[] {
  if (!Array.isArray(results)) {
    return results as unknown as T[];
  }
  const severityStatuses = ["critical", "high", "medium", "low"];
  const filtered: T[] = [];
  for (const result of results) {
    const status = (result.status ?? "").toLowerCase();
    if (!severityStatuses.includes(status)) {
      filtered.push(result);
      continue;
    }
    if (!meetsSeverityThreshold(result.status, threshold)) {
      continue;
    }
    filtered.push({
      ...result,
      vulnerabilities: filterBySeverity(result.vulnerabilities, threshold, v => v.severity),
    });
  }
  return filtered;
}

/**
 * Visibility rule for already-stored entries (e.g. the Ignored Vulnerabilities view):
 * Malicious is always shown, entries without a recognizable severity are kept, the rest follow the threshold.
 */
export function isVisibleForThreshold(severity: string | undefined, threshold: string | undefined): boolean {
  const normalized = (severity ?? "").trim().toLowerCase();
  if (normalized === "malicious") {
    return true;
  }
  if (!SEVERITY_ORDER.includes(normalized === "info" ? "informational" : normalized)) {
    return true;
  }
  return meetsSeverityThreshold(severity, threshold);
}
