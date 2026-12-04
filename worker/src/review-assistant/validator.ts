import type { BusinessCategory } from "../types";
import { isValidAspectForCategory } from "./aspects";
import {
  ALLOWED_REVIEW_LANGUAGES,
  ALLOWED_REVIEW_LENGTHS,
  ALLOWED_REVIEW_TONES,
  type ReviewTemplate,
  type TemplateValidationIssue,
} from "./types";

const VALID_CATEGORIES = new Set<BusinessCategory>([
  "hotel",
  "restaurant",
  "cafe",
  "salon",
  "other",
]);

const ALLOWED_PLACEHOLDERS = new Set([
  "business_name",
  "aspects_phrase",
  "customer_note",
]);

/**
 * Patterns representing unsupported factual claims or marketing hype that must
 * never be hardcoded into templates.
 */
const PROHIBITED_CLAIM_PATTERNS: readonly RegExp[] = [
  /\bfriendly staff\b/i,
  /\bexcellent service\b/i,
  /\bdelicious food\b/i,
  /\bclean rooms?\b/i,
  /\bbeautiful ambience\b/i,
  /\baffordable\b/i,
  /\bprofessional staff\b/i,
  /\bfast delivery\b/i,
  /\bhigh[- ]quality products?\b/i,
  /\bgreat overall experience\b/i,
  /\bbest in town\b/i,
  /\b100%\s*recommend\b/i,
  /\bcomfortable stop\b/i,
  /\baaramdayak\b/i,
  /\bsmoothly manage\b/i,
  /\bkaam smoothly\b/i,
  /\bspot to unwind\b/i,
  /\bchill karne\b/i,
];

/**
 * Grammar, article, preposition, and aspect-usage anti-patterns that must
 * never appear in review templates.
 */
const SUSPICIOUS_GRAMMAR_PATTERNS: readonly RegExp[] = [
  /\b[Aa]\s+(?:appointment|experience|interaction|outing|impression|overall|hour)\b/,
  /\bHad\s+a\s+(?:hotel|salon|caf[eé]|time|stop)\b/i,
  /\bpar\s+mera\s+(?:hotel|caf[eé]|kaam|khana)\b/i,
  /\bimpression\s+of\s+\{\{aspects_phrase\}\}/i,
  /\bnoticed\s+\{\{aspects_phrase\}\}\s+right\s+away\b/i,
  /\bexperience\s+of\s+(?:the\s+)?value\s+for\s+money\b/i,
  /\bdekh\s+kar\s+(?:achha|accha)\s+laga\b/i,
  /\{\{aspects_phrase\}\}\s+ka\s+experience\s+kaafi\s+smooth\b/i,
  /\bbahut\s+theek\s+laga\b/i,
  /\byahan\s+ka\s+\{\{aspects_phrase\}\}/i,
  /\{\{aspects_phrase\}\}\s+was\b/i,
];

function validatePatternText(
  id: string,
  pattern: string,
  language: ReviewTemplate["language"],
  requiresAspects: boolean,
  requiresNote: boolean,
  label: "pattern" | "longPattern",
): TemplateValidationIssue[] {
  const issues: TemplateValidationIssue[] = [];

  if (typeof pattern !== "string" || !pattern.trim()) {
    issues.push({ templateId: id, message: `Template ${label} cannot be empty.` });
    return issues;
  }

  // Detect malformed braces outside valid {{placeholder}} tokens
  const withoutValidPlaceholders = pattern.replace(
    /\{\{([a-z0-9_]+)\}\}/g,
    (_, key: string) => {
      if (!ALLOWED_PLACEHOLDERS.has(key)) {
        issues.push({
          templateId: id,
          message: `Unsupported placeholder '{{${key}}}' in ${label}.`,
        });
      }
      return "";
    },
  );

  if (/[{}]/.test(withoutValidPlaceholders)) {
    issues.push({
      templateId: id,
      message: `Template ${label} contains malformed placeholder braces.`,
    });
  }

  const hasAspectsPlaceholder = pattern.includes("{{aspects_phrase}}");
  const hasNotePlaceholder = pattern.includes("{{customer_note}}");

  if (requiresAspects !== hasAspectsPlaceholder) {
    issues.push({
      templateId: id,
      message: `requiresAspects flag must match presence of {{aspects_phrase}} in ${label}.`,
    });
  }

  if (requiresNote !== hasNotePlaceholder) {
    issues.push({
      templateId: id,
      message: `requiresNote flag must match presence of {{customer_note}} in ${label}.`,
    });
  }

  for (const claimRegex of PROHIBITED_CLAIM_PATTERNS) {
    if (claimRegex.test(pattern)) {
      issues.push({
        templateId: id,
        message: `Template ${label} contains prohibited hardcoded claim matching ${claimRegex.source}.`,
      });
    }
  }

  for (const grammarRegex of SUSPICIOUS_GRAMMAR_PATTERNS) {
    if (grammarRegex.test(pattern)) {
      issues.push({
        templateId: id,
        message: `Template ${label} contains awkward or ungrammatical pattern matching ${grammarRegex.source}.`,
      });
    }
  }

  if (/[.!?]\s+[a-z]/.test(pattern)) {
    issues.push({
      templateId: id,
      message: `Template ${label} starts a sentence with a lowercase letter after sentence punctuation.`,
    });
  }

  if (
    language === "hinglish" &&
    /\bachha\b/i.test(pattern) &&
    /\baccha\b/i.test(pattern)
  ) {
    issues.push({
      templateId: id,
      message: `Hinglish template ${label} mixes inconsistent 'achha'/'accha' spelling.`,
    });
  }

  return issues;
}

export function validateTemplate(
  template: ReviewTemplate,
): TemplateValidationIssue[] {
  const issues: TemplateValidationIssue[] = [];
  const id = typeof template.id === "string" ? template.id.trim() : "";

  if (!id) {
    issues.push({ templateId: String(template.id), message: "Template id is required." });
  }

  if (template.version !== 1) {
    issues.push({ templateId: id, message: "Template version must be 1." });
  }

  if (!VALID_CATEGORIES.has(template.category)) {
    issues.push({
      templateId: id,
      message: `Invalid category '${String(template.category)}'.`,
    });
  }

  if (!ALLOWED_REVIEW_LANGUAGES.has(template.language)) {
    issues.push({
      templateId: id,
      message: `Invalid language '${String(template.language)}'.`,
    });
  }

  if (!ALLOWED_REVIEW_TONES.has(template.tone)) {
    issues.push({
      templateId: id,
      message: `Invalid tone '${String(template.tone)}'.`,
    });
  }

  if (!ALLOWED_REVIEW_LENGTHS.has(template.length)) {
    issues.push({
      templateId: id,
      message: `Invalid length '${String(template.length)}'.`,
    });
  }

  // Structural factual-integrity rule: every template must require confirmed
  // aspects or a customer note.
  if (!template.requiresAspects && !template.requiresNote) {
    issues.push({
      templateId: id,
      message: "Template must require at least aspects or a customer note.",
    });
  }

  if (template.allowedAspects !== undefined) {
    if (!Array.isArray(template.allowedAspects)) {
      issues.push({
        templateId: id,
        message: "allowedAspects must be an array when provided.",
      });
    } else if (VALID_CATEGORIES.has(template.category)) {
      for (const aspect of template.allowedAspects) {
        if (!isValidAspectForCategory(template.category, aspect)) {
          issues.push({
            templateId: id,
            message: `Aspect '${aspect}' is not valid for category '${template.category}'.`,
          });
        }
      }
    }
  }

  issues.push(
    ...validatePatternText(
      id,
      template.pattern,
      template.language,
      template.requiresAspects,
      template.requiresNote,
      "pattern",
    ),
  );

  if (template.longPattern !== undefined) {
    issues.push(
      ...validatePatternText(
        id,
        template.longPattern,
        template.language,
        template.requiresAspects,
        template.requiresNote,
        "longPattern",
      ),
    );
  }

  return issues;
}

export function validateTemplateLibrary(
  templates: readonly ReviewTemplate[],
): TemplateValidationIssue[] {
  const issues: TemplateValidationIssue[] = [];
  const seenIds = new Set<string>();

  for (const template of templates) {
    const trimmedId = typeof template.id === "string" ? template.id.trim() : "";
    if (trimmedId) {
      if (seenIds.has(trimmedId)) {
        issues.push({
          templateId: trimmedId,
          message: `Duplicate template id '${trimmedId}'.`,
        });
      }
      seenIds.add(trimmedId);
    }
    issues.push(...validateTemplate(template));
  }

  return issues;
}
