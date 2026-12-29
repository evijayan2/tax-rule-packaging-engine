import type { ITaxRulePackage, ITaxRuleVersion } from "../domain/types.js";
import { runValidationPipeline, type IPipelineReport } from "../validation/validationPipeline.js";
import { runPackageRegressionTests, type IRegressionRunReport } from "../testing/regressionRunner.js";
import { evaluateApprovalGate } from "../governance/approvalGate.js";
import { computePackageChecksum, computeVersionChecksum, signPackageChecksum } from "./checksumService.js";

export interface IBuildPackageOptions {
  publisherId: string;
  allowSingleOwnerOverride?: boolean;
  allowUnsigned?: boolean;
  signingPrivateKeyPem?: string;
  signingKeyId?: string;
}

export interface ISealedPackageResult {
  package: ITaxRulePackage;
  validationReport: IPipelineReport;
  regressionReport: IRegressionRunReport;
  exportedJson: string;
}

/**
 * Seals an individual version by attaching checksum and updating status to PUBLISHED.
 */
function sealVersion(version: ITaxRuleVersion, publisherId: string, timestamp: string): ITaxRuleVersion {
  const checksum = computeVersionChecksum(version);
  return {
    ...version,
    status: "PUBLISHED",
    checksum,
    publishedAt: timestamp,
    publishedBy: publisherId
  };
}

/**
 * Builds, validates, tests, and cryptographically seals an immutable TaxRulePackage.
 * Fails closed if validation, regression tests, approval gate, or signing requirements are not met.
 * @param draftPackage - The raw unsealed tax rule package.
 * @param options - Build options containing publisher identity and signing config.
 * @returns Sealed package result.
 */
export function buildTaxRulePackage(
  draftPackage: ITaxRulePackage,
  options: IBuildPackageOptions
): ISealedPackageResult {
  // Step 1: Run Multi-Tier Validation Pipeline
  const validationReport = runValidationPipeline(draftPackage);
  if (!validationReport.isValid) {
    throw new Error(
      `Package validation failed with ${validationReport.totalIssues} issue(s): ` +
      validationReport.issues.map((i) => `[${i.code}] ${i.message}`).join("; ")
    );
  }

  // Step 2: Run Regression Test Suite (100% pass required)
  const regressionReport = runPackageRegressionTests(draftPackage);
  if (!regressionReport.passed) {
    throw new Error(
      `Package regression test suite failed: ${regressionReport.failCount} failed of ${regressionReport.totalTests} tests.`
    );
  }

  // Step 3: Enforce Approval Gate (separation of duties unless explicitly overridden)
  for (const rule of draftPackage.rules) {
    for (const version of rule.versions) {
      const gate = evaluateApprovalGate(version, validationReport, regressionReport, {
        approverId: options.publisherId,
        allowSingleOwnerOverride: options.allowSingleOwnerOverride === true
      });
      if (!gate.canApprove) {
        throw new Error(
          `Approval gate blocked ${rule.ruleCode}@${version.versionCode}: ${gate.reasons.join("; ")}`
        );
      }
    }
  }

  // Step 4: Require cryptographic signing key unless explicitly building unsigned dev package
  const signingKey = (options.signingPrivateKeyPem ?? process.env.TAXPACK_SIGNING_PRIVATE_KEY)?.trim();
  if (!signingKey && options.allowUnsigned !== true) {
    throw new Error(
      "Refusing to build unsigned tax rule package. Configure TAXPACK_SIGNING_PRIVATE_KEY (or signingPrivateKeyPem), or explicitly set allowUnsigned: true (--unsigned) for non-production builds."
    );
  }

  // Step 5: Seal all versions and generate package manifest
  const now = new Date().toISOString();
  const sealedRules = draftPackage.rules.map((rule) => ({
    ...rule,
    versions: rule.versions.map((v) => sealVersion(v, options.publisherId, now))
  }));

  const intermediatePkg: ITaxRulePackage = {
    ...draftPackage,
    rules: sealedRules,
    generatedAt: now
  };

  const manifestChecksum = computePackageChecksum(intermediatePkg);
  const manifestSignature = signingKey
    ? signPackageChecksum(manifestChecksum, signingKey)
    : undefined;
  const signingKeyId = manifestSignature
    ? (options.signingKeyId ?? process.env.TAXPACK_SIGNING_KEY_ID)
    : undefined;
  const sealedPackage: ITaxRulePackage = {
    ...intermediatePkg,
    manifestChecksum,
    ...(manifestSignature ? { manifestSignature } : {}),
    ...(signingKeyId ? { signingKeyId } : {})
  };

  return {
    package: sealedPackage,
    validationReport,
    regressionReport,
    exportedJson: JSON.stringify(sealedPackage, null, 2)
  };
}

