import type { ITaxRule, ITaxRulePackage, ITaxRuleVersion } from "../domain/types.js";
import type { IValidationIssue, IValidationResult } from "./structuralValidator.js";

/**
 * Parses an ISO date/datetime string into epoch milliseconds, rejecting invalid dates.
 */
function parseTimestamp(value: string): number | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Validates that a single version has valid, non-inverted effective dates.
 */
function validateVersionDateBounds(
  ruleCode: string,
  version: ITaxRuleVersion
): { start: number; end: number } | { issue: IValidationIssue } {
  const start = parseTimestamp(version.effectiveFrom);
  if (start === null) {
    return {
      issue: {
        path: `rules.${ruleCode}.versions.${version.versionCode}.effectiveFrom`,
        message: `Version ${version.versionCode} has an invalid effectiveFrom date.`,
        code: "INVALID_DATE_RANGE"
      }
    };
  }

  let end = Infinity;
  if (version.effectiveTo !== null && version.effectiveTo !== undefined) {
    const parsedEnd = parseTimestamp(version.effectiveTo);
    if (parsedEnd === null) {
      return {
        issue: {
          path: `rules.${ruleCode}.versions.${version.versionCode}.effectiveTo`,
          message: `Version ${version.versionCode} has an invalid effectiveTo date.`,
          code: "INVALID_DATE_RANGE"
        }
      };
    }
    if (parsedEnd <= start) {
      return {
        issue: {
          path: `rules.${ruleCode}.versions.${version.versionCode}`,
          message: `Version ${version.versionCode} effectiveTo must be strictly after effectiveFrom.`,
          code: "INVALID_DATE_RANGE"
        }
      };
    }
    end = parsedEnd;
  }

  return { start, end };
}

/**
 * Determines whether two effective date ranges overlap using half-open [start, end) semantics.
 * Null effectiveTo represents an open-ended/infinite range.
 */
function rangesOverlap(
  startA: number,
  endA: number,
  startB: number,
  endB: number
): boolean {
  return startA < endB && endA > startB;
}

/**
 * Validates that all versions for a single tax rule have valid, non-overlapping date ranges.
 * @param rule - The tax rule containing version records.
 * @returns Validation result with any invalid ranges or overlap collisions.
 */
export function validateRuleDateRanges(rule: ITaxRule): IValidationResult {
  const issues: IValidationIssue[] = [];
  const validRanges: Array<{ versionCode: string; start: number; end: number }> = [];

  for (const version of rule.versions) {
    const parsed = validateVersionDateBounds(rule.ruleCode, version);
    if ("issue" in parsed) {
      issues.push(parsed.issue);
    } else {
      validRanges.push({ versionCode: version.versionCode, start: parsed.start, end: parsed.end });
    }
  }

  for (let i = 0; i < validRanges.length; i++) {
    for (let j = i + 1; j < validRanges.length; j++) {
      const a = validRanges[i];
      const b = validRanges[j];
      if (rangesOverlap(a.start, a.end, b.start, b.end)) {
        issues.push({
          path: `rules.${rule.ruleCode}.versions`,
          message: `Collision between version ${a.versionCode} and ${b.versionCode}: effective date ranges overlap.`,
          code: "DATE_OVERLAP_COLLISION"
        });
      }
    }
  }

  return { isValid: issues.length === 0, issues };
}

/**
 * Validates that no rules within a tax rule package have invalid or overlapping version date ranges.
 * @param pkg - The tax rule package to validate.
 * @returns Validation result across all package rules.
 */
export function validatePackageDateRanges(pkg: ITaxRulePackage): IValidationResult {
  const issues: IValidationIssue[] = [];

  for (const rule of pkg.rules) {
    const result = validateRuleDateRanges(rule);
    if (!result.isValid) {
      issues.push(...result.issues);
    }
  }

  return { isValid: issues.length === 0, issues };
}

