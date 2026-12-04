import type { BusinessCategory } from "../types";

export type ReviewLanguage = "en" | "hinglish";

export type ReviewTone = "warm" | "concise" | "detailed";

export type ReviewLength = "short" | "medium" | "long";

export const ALLOWED_REVIEW_LANGUAGES = new Set<ReviewLanguage>([
  "en",
  "hinglish",
]);

export const ALLOWED_REVIEW_TONES = new Set<ReviewTone>([
  "warm",
  "concise",
  "detailed",
]);

export const ALLOWED_REVIEW_LENGTHS = new Set<ReviewLength>([
  "short",
  "medium",
  "long",
]);

export const MAX_CONFIRMED_ASPECTS = 5;
export const MAX_CUSTOMER_NOTE_LENGTH = 120;
export const MAX_BUSINESS_NAME_LENGTH = 120;

export interface AspectDefinition {
  readonly key: string;
  readonly enPhrase: string;
  readonly hinglishPhrase: string;
}

export interface ReviewTemplate {
  readonly id: string;
  readonly version: 1;
  readonly category: BusinessCategory;
  readonly language: ReviewLanguage;
  readonly tone: ReviewTone;
  readonly length: ReviewLength;
  readonly requiresAspects: boolean;
  readonly requiresNote: boolean;
  readonly allowedAspects?: readonly string[];
  readonly pattern: string;
  readonly longPattern?: string;
}

export interface GenerateReviewInput {
  category: BusinessCategory;
  language: ReviewLanguage;
  tone?: ReviewTone;
  length?: ReviewLength;
  businessName?: string;
  aspects?: readonly string[];
  customerNote?: string;
  excludeIds?: readonly string[];
  selectionSeed?: number;
  random?: () => number;
}

export type ReviewErrorCode =
  | "INVALID_INPUT"
  | "NO_FACTUAL_INPUT"
  | "NO_ELIGIBLE_TEMPLATE"
  | "EXCLUSION_EXHAUSTED";

export type GenerateReviewResult =
  | {
      ok: true;
      templateId: string;
      draft: string;
      category: BusinessCategory;
      language: ReviewLanguage;
      tone: ReviewTone;
      length: ReviewLength;
      usedAspects: string[];
    }
  | {
      ok: false;
      code: ReviewErrorCode;
      error: string;
      availableCount?: number;
    };

export interface TemplateValidationIssue {
  templateId: string;
  message: string;
}
