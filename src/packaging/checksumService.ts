import { createHash, generateKeyPairSync, sign, verify } from "node:crypto";
import type { ITaxRulePackage, ITaxRuleVersion } from "../domain/types.js";
import { stringifyCanonicalJson } from "./canonicalJson.js";

/**
 * Computes a SHA-256 hash string for an arbitrary input string.
 * @param content - Text content to hash.
 * @returns Hash string prefixed with sha256:
 */
export function computeSha256(content: string): string {
  const hash = createHash("sha256").update(content, "utf8").digest("hex");
  return `sha256:${hash}`;
}

/**
 * Computes a cryptographic checksum for a TaxRuleVersion's core regulatory definition.
 * Excludes mutable operational fields like approvedBy/approvedAt so canonical hash is immutable.
 * @param version - The tax rule version.
 * @returns Canonical SHA-256 checksum string.
 */
export function computeVersionChecksum(version: ITaxRuleVersion): string {
  const canonicalPayload = {
    versionCode: version.versionCode,
    versionNumber: version.versionNumber,
    ruleType: version.ruleType,
    ruleData: version.ruleData,
    effectiveFrom: version.effectiveFrom,
    effectiveTo: version.effectiveTo ?? null,
    citations: version.citations
  };

  const serialized = stringifyCanonicalJson(canonicalPayload);
  return computeSha256(serialized);
}

/**
 * Computes a composite manifest checksum for an entire TaxRulePackage.
 * @param pkg - The package object.
 * @returns Canonical SHA-256 checksum string.
 */
export function computePackageChecksum(pkg: ITaxRulePackage): string {
  const canonicalPayload = {
    packageCode: pkg.packageCode,
    version: pkg.version,
    jurisdictionCode: pkg.jurisdictionCode,
    jurisdictions: pkg.jurisdictions,
    rules: pkg.rules.map((r) => ({
      ruleCode: r.ruleCode,
      taxType: r.taxType,
      category: r.category,
      jurisdictionCode: r.jurisdictionCode,
      versions: r.versions.map((v) => ({
        versionCode: v.versionCode,
        checksum: v.checksum ?? computeVersionChecksum(v)
      }))
    }))
  };

  const serialized = stringifyCanonicalJson(canonicalPayload);
  return computeSha256(serialized);
}

/**
 * Verifies that a rule version matches its assigned checksum.
 * @param version - The version to verify.
 * @returns True if valid, false if tampered or mismatched.
 */
export function verifyVersionChecksum(version: ITaxRuleVersion): boolean {
  if (!version.checksum) return false;
  const expected = computeVersionChecksum(version);
  return version.checksum === expected;
}

const ED25519_PREFIX = "ed25519:";

function normalizePem(pem: string): string {
  return pem.replace(/\\n/g, "\n").trim();
}

/**
 * Generates a new Ed25519 PEM keypair for signing and verifying tax rule packages.
 */
export function generatePackageSigningKeyPair(): { publicKeyPem: string; privateKeyPem: string } {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString()
  };
}

/**
 * Signs a canonical package manifest checksum using an Ed25519 private key (PEM).
 * @returns Signature prefixed with `ed25519:`.
 */
export function signPackageChecksum(manifestChecksum: string, privateKeyPem: string): string {
  if (!manifestChecksum) {
    throw new Error("manifestChecksum is required for signing.");
  }
  const normalizedKey = normalizePem(privateKeyPem);
  if (!normalizedKey) {
    throw new Error("Ed25519 private key PEM is required for signing.");
  }
  const sig = sign(null, Buffer.from(manifestChecksum, "utf8"), normalizedKey);
  return `${ED25519_PREFIX}${sig.toString("base64")}`;
}

/**
 * Verifies an Ed25519 signature over a package manifest checksum using a pinned public key (PEM).
 */
export function verifyPackageSignature(
  manifestChecksum: string,
  manifestSignature: string,
  publicKeyPem: string
): boolean {
  if (!manifestChecksum || !manifestSignature || !publicKeyPem) return false;
  if (!manifestSignature.startsWith(ED25519_PREFIX)) return false;
  try {
    const sigBuf = Buffer.from(manifestSignature.slice(ED25519_PREFIX.length), "base64");
    const normalizedKey = normalizePem(publicKeyPem);
    return verify(null, Buffer.from(manifestChecksum, "utf8"), normalizedKey, sigBuf);
  } catch {
    return false;
  }
}

