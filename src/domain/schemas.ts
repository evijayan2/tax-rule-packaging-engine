import { z } from "zod";

/**
 * Zod validation schemas for TaxShield Versioned Tax Rules Architecture.
 * Validates domain integrity prior to packaging and sealing.
 */

export const jurisdictionLevelEnum = z.enum([
  "FEDERAL",
  "STATE",
  "COUNTY",
  "CITY",
  "MUNICIPALITY",
  "SCHOOL_DISTRICT",
  "SPECIAL_TAX_DISTRICT"
]);

export const ruleTypeEnum = z.enum([
  "FLAT_RATE",
  "BRACKET_PERCENTAGE",
  "STANDARD_ALLOWANCE",
  "THRESHOLD",
  "PER_MILE_RATE"
]);

export const ruleStatusEnum = z.enum([
  "DRAFT",
  "VALIDATION_PENDING",
  "VALIDATED",
  "REVIEW_PENDING",
  "APPROVED",
  "PUBLISHED",
  "SUPERSEDED",
  "RETIRED"
]);

export const citationTierEnum = z.enum([
  "TIER_1_OFFICIAL",
  "TIER_2_SECONDARY",
  "TIER_3_THIRD_PARTY"
]);

export const parameterValueTypeEnum = z.enum([
  "RATE",
  "AMOUNT",
  "THRESHOLD",
  "PERCENTAGE",
  "BOOLEAN",
  "STRING",
  "JSON"
]);

export const filingStatusEnum = z.enum([
  "SINGLE",
  "MARRIED_FILING_JOINTLY",
  "MARRIED_FILING_SEPARATELY",
  "HEAD_OF_HOUSEHOLD"
]);

export const jurisdictionSchema = z.object({
  code: z.string().min(1, "Jurisdiction code cannot be empty"),
  name: z.string().min(1, "Jurisdiction name cannot be empty"),
  level: jurisdictionLevelEnum,
  state: z.string().length(2).nullable().optional(),
  parentJurisdictionCode: z.string().nullable().optional()
});

export const citationSchema = z.object({
  authority: z.string().min(1, "Citation authority is required"),
  title: z.string().min(1, "Citation title is required"),
  statuteReference: z.string().min(1, "Statute reference is required"),
  sourceUrl: z.string().url("Source URL must be a valid URL"),
  documentHash: z.string().nullable().optional(),
  publicationDate: z.string().regex(/^\d{4}-\d{2}-\d{2}/, "Publication date must be ISO YYYY-MM-DD"),
  citationTier: citationTierEnum,
  excerpt: z.string().nullable().optional(),
  notes: z.string().nullable().optional()
});

export const parameterSchema = z.object({
  parameterCode: z.string().min(1, "Parameter code is required"),
  valueType: parameterValueTypeEnum,
  numericValue: z.number().nullable().optional(),
  stringValue: z.string().nullable().optional(),
  jsonValue: z.record(z.unknown()).nullable().optional(),
  unit: z.string().nullable().optional()
});

export const bracketSchema = z.object({
  filingStatus: filingStatusEnum,
  bracketSequence: z.number().int().positive(),
  incomeFrom: z.number().finite().nonnegative(),
  incomeTo: z.number().finite().positive().nullable().optional(),
  baseTax: z.number().finite().nonnegative(),
  marginalRate: z.number().finite().min(0).max(1)
});

export const filingStatusBracketEntrySchema = z.object({
  incomeFrom: z.number().finite().nonnegative().optional(),
  incomeTo: z.number().finite().positive().nullable().optional(),
  over: z.number().finite().nonnegative().optional(),
  max: z.number().finite().positive().nullable().optional(),
  marginalRate: z.number().finite().min(0).max(1).optional(),
  rate: z.number().finite().min(0).max(1).optional(),
  baseTax: z.number().finite().nonnegative()
}).refine(
  (b) => (b.incomeFrom !== undefined || b.over !== undefined) && (b.marginalRate !== undefined || b.rate !== undefined),
  { message: "Bracket entry must specify incomeFrom/over and marginalRate/rate" }
);

export const flatRateRuleDataSchema = z.object({
  rate: z.number().finite(),
  wageCap: z.number().finite().optional(),
  supplementalRate: z.number().finite().min(0).max(1).optional(),
  statutoryCeiling: z.number().finite().min(0).max(1).optional(),
  statutoryFloor: z.number().finite().min(0).max(1).optional(),
  maxRate: z.number().finite().min(0).max(1).optional(),
  minRate: z.number().finite().min(0).max(1).optional(),
  county: z.string().min(1).optional(),
  psdCode: z.string().min(1).optional(),
  parameters: z.array(parameterSchema).optional()
});

export const bracketRuleDataSchema = z.object({
  brackets: z.union([
    z.array(bracketSchema).min(1),
    z.record(filingStatusEnum, z.array(filingStatusBracketEntrySchema).min(1))
  ]),
  standardAllowances: z.record(filingStatusEnum, z.number().finite().nonnegative()).optional(),
  parameters: z.array(parameterSchema).optional()
});

export const thresholdRuleDataSchema = z.object({
  threshold: z.number().finite().nonnegative(),
  rate: z.number().finite().min(0).max(1).optional(),
  parameters: z.array(parameterSchema).optional()
});

export const perMileRuleDataSchema = z.object({
  rate: z.number().finite().nonnegative().optional(),
  ratePerMile: z.number().finite().nonnegative().optional(),
  parameters: z.array(parameterSchema).optional()
}).refine(
  (d) => d.rate !== undefined || d.ratePerMile !== undefined,
  { message: "PER_MILE_RATE ruleData must include rate or ratePerMile" }
);

export const standardAllowanceRuleDataSchema = z.object({
  annualAllowance: z.number().finite().nonnegative().optional(),
  standardAllowances: z.record(filingStatusEnum, z.number().finite().nonnegative()).optional(),
  amount: z.number().finite().nonnegative().optional(),
  parameters: z.array(parameterSchema).optional()
}).refine(
  (d) => d.annualAllowance !== undefined || d.standardAllowances !== undefined || d.amount !== undefined,
  { message: "STANDARD_ALLOWANCE ruleData must include annualAllowance, standardAllowances, or amount" }
);

const ruleDataByType = {
  FLAT_RATE: flatRateRuleDataSchema,
  BRACKET_PERCENTAGE: bracketRuleDataSchema,
  THRESHOLD: thresholdRuleDataSchema,
  PER_MILE_RATE: perMileRuleDataSchema,
  STANDARD_ALLOWANCE: standardAllowanceRuleDataSchema
} as const;

export const testCaseSchema = z.object({
  id: z.string().min(1, "Test case ID is required"),
  description: z.string().min(1, "Test case description is required"),
  inputPayload: z.record(z.unknown()),
  expectedOutput: z.record(z.unknown())
});

export const ruleVersionSchema = z.object({
  versionCode: z.string().min(1, "Version code is required"),
  versionNumber: z.number().int().positive(),
  status: ruleStatusEnum,
  ruleType: ruleTypeEnum,
  ruleData: z.record(z.unknown()),
  effectiveFrom: z.string().datetime({ message: "effectiveFrom must be valid ISO datetime" }),
  effectiveTo: z.string().datetime({ message: "effectiveTo must be valid ISO datetime" }).nullable().optional(),
  citations: z.array(citationSchema).min(1, "At least one authoritative citation is required"),
  testCases: z.array(testCaseSchema).min(1, "At least one regression test case is required"),
  checksum: z.string().optional(),
  createdAt: z.string().datetime(),
  createdBy: z.string().min(1, "createdBy actor ID is required"),
  approvedAt: z.string().datetime().nullable().optional(),
  approvedBy: z.string().nullable().optional(),
  publishedAt: z.string().datetime().nullable().optional(),
  publishedBy: z.string().nullable().optional()
}).superRefine((val, ctx) => {
  const fromMs = Date.parse(val.effectiveFrom);
  if (!Number.isFinite(fromMs)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["effectiveFrom"],
      message: "effectiveFrom must be a valid finite timestamp"
    });
  } else if (val.effectiveTo !== null && val.effectiveTo !== undefined) {
    const toMs = Date.parse(val.effectiveTo);
    if (!Number.isFinite(toMs) || toMs <= fromMs) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["effectiveTo"],
        message: "effectiveTo must be strictly after effectiveFrom"
      });
    }
  }

  const dataSchema = ruleDataByType[val.ruleType];
  const parsedData = dataSchema.safeParse(val.ruleData);
  if (!parsedData.success) {
    for (const issue of parsedData.error.issues) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["ruleData", ...issue.path],
        message: issue.message
      });
    }
  }
});

export const ruleSchema = z.object({
  ruleCode: z.string().min(1, "Rule code is required"),
  name: z.string().min(1, "Rule name is required"),
  category: z.string().min(1, "Category is required"),
  taxType: z.string().min(1, "Tax type is required"),
  jurisdictionCode: z.string().min(1, "Jurisdiction code is required"),
  description: z.string().nullable().optional(),
  versions: z.array(ruleVersionSchema).min(1, "Rule must have at least one version")
});

export const taxRulePackageSchema = z.object({
  packageCode: z.string().min(1, "Package code is required"),
  name: z.string().min(1, "Package name is required"),
  version: z.string().min(1, "Package semver version is required"),
  jurisdictionCode: z.string().min(1, "Primary jurisdiction code is required"),
  jurisdictions: z.array(jurisdictionSchema).min(1, "At least one jurisdiction required"),
  rules: z.array(ruleSchema).min(1, "At least one tax rule required"),
  manifestChecksum: z.string().optional(),
  manifestSignature: z.string().optional(),
  signingKeyId: z.string().optional(),
  generatedAt: z.string().datetime()
});

