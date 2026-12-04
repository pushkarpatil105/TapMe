import type { BusinessCategory } from "../types";
import {
  formatConfirmedAspectsPhrase,
  isPluralAspectsSelection,
  isValidAspectForCategory,
} from "./aspects";
import { STARTER_TEMPLATES } from "./templates";
import {
  ALLOWED_REVIEW_LANGUAGES,
  ALLOWED_REVIEW_TONES,
  MAX_BUSINESS_NAME_LENGTH,
  MAX_CONFIRMED_ASPECTS,
  MAX_CUSTOMER_NOTE_LENGTH,
  type GenerateReviewInput,
  type GenerateReviewResult,
  type ReviewLanguage,
  type ReviewTemplate,
  type ReviewTone,
} from "./types";

const VALID_CATEGORIES = new Set<BusinessCategory>([
  "hotel",
  "restaurant",
  "cafe",
  "salon",
  "other",
]);

const CONTROL_CHARS_REGEX = /[\x00-\x1F\x7F]/;

function cryptoRandomFloat(): number {
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return buf[0] / 0x100000000;
}

function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0);
  };
}

/**
 * Unbiased bounded random integer in [0, bound) using rejection sampling
 * on 32-bit unsigned integers to avoid modulo bias.
 */
function nextUnbiasedInt(nextUint32: () => number, bound: number): number {
  if (bound <= 1) return 0;
  const maxValid = 0x100000000 - (0x100000000 % bound);
  let candidate = nextUint32();
  while (candidate >= maxValid) {
    candidate = nextUint32();
  }
  return candidate % bound;
}

function shuffleSeeded<T>(items: readonly T[], seed: number): T[] {
  const copy = items.slice();
  const nextUint32 = createMulberry32(seed);
  for (let i = copy.length - 1; i > 0; i--) {
    const j = nextUnbiasedInt(nextUint32, i + 1);
    const tmp = copy[i];
    copy[i] = copy[j];
    copy[j] = tmp;
  }
  return copy;
}

interface NormalizedReviewInput {
  category: BusinessCategory;
  language: ReviewLanguage;
  tone: ReviewTone | null;
  length: "short" | "long";
  businessName: string;
  aspects: string[];
  customerNote: string | null;
  excludeIds: Set<string>;
  selectionSeed: number | null;
  random: (() => number) | null;
}

function validateAndNormalizeInput(
  input: GenerateReviewInput,
): { ok: true; data: NormalizedReviewInput } | { ok: false; result: GenerateReviewResult } {
  if (!input || typeof input !== "object") {
    return {
      ok: false,
      result: { ok: false, code: "INVALID_INPUT", error: "Input must be an object." },
    };
  }

  if (!VALID_CATEGORIES.has(input.category)) {
    return {
      ok: false,
      result: {
        ok: false,
        code: "INVALID_INPUT",
        error: `Invalid business category '${String(input.category)}'.`,
      },
    };
  }

  if (!ALLOWED_REVIEW_LANGUAGES.has(input.language)) {
    return {
      ok: false,
      result: {
        ok: false,
        code: "INVALID_INPUT",
        error: `Invalid language '${String(input.language)}'.`,
      },
    };
  }

  let normalizedTone: ReviewTone | null = null;
  if (input.tone !== undefined) {
    if (!ALLOWED_REVIEW_TONES.has(input.tone)) {
      return {
        ok: false,
        result: {
          ok: false,
          code: "INVALID_INPUT",
          error: `Invalid tone '${String(input.tone)}'.`,
        },
      };
    }
    normalizedTone = input.tone;
  }

  let normalizedLength: "short" | "long" = "short";
  if (input.length !== undefined) {
    if (input.length !== "short" && input.length !== "long") {
      return {
        ok: false,
        result: {
          ok: false,
          code: "INVALID_INPUT",
          error: `Invalid length '${String(input.length)}'.`,
        },
      };
    }
    normalizedLength = input.length;
  }

  // Validate aspects
  const rawAspects = input.aspects ?? [];
  if (!Array.isArray(rawAspects)) {
    return {
      ok: false,
      result: { ok: false, code: "INVALID_INPUT", error: "aspects must be an array." },
    };
  }

  if (rawAspects.length > MAX_CONFIRMED_ASPECTS) {
    return {
      ok: false,
      result: {
        ok: false,
        code: "INVALID_INPUT",
        error: `At most ${MAX_CONFIRMED_ASPECTS} aspects may be selected.`,
      },
    };
  }

  const seenAspects = new Set<string>();
  const validatedAspects: string[] = [];
  for (const aspect of rawAspects) {
    if (typeof aspect !== "string" || !isValidAspectForCategory(input.category, aspect)) {
      return {
        ok: false,
        result: {
          ok: false,
          code: "INVALID_INPUT",
          error: `Aspect '${String(aspect)}' is not valid for category '${input.category}'.`,
        },
      };
    }
    if (seenAspects.has(aspect)) {
      return {
        ok: false,
        result: {
          ok: false,
          code: "INVALID_INPUT",
          error: `Duplicate aspect '${aspect}' is not allowed.`,
        },
      };
    }
    seenAspects.add(aspect);
    validatedAspects.push(aspect);
  }

  // Validate optional customerNote
  let cleanNote: string | null = null;
  if (input.customerNote !== undefined) {
    if (typeof input.customerNote !== "string") {
      return {
        ok: false,
        result: { ok: false, code: "INVALID_INPUT", error: "customerNote must be a string." },
      };
    }
    if (CONTROL_CHARS_REGEX.test(input.customerNote)) {
      return {
        ok: false,
        result: {
          ok: false,
          code: "INVALID_INPUT",
          error: "customerNote cannot contain control characters.",
        },
      };
    }
    const trimmed = input.customerNote.trim();
    if (!trimmed) {
      return {
        ok: false,
        result: {
          ok: false,
          code: "INVALID_INPUT",
          error: "customerNote cannot be empty after trimming.",
        },
      };
    }
    if (trimmed.length > MAX_CUSTOMER_NOTE_LENGTH) {
      return {
        ok: false,
        result: {
          ok: false,
          code: "INVALID_INPUT",
          error: `customerNote exceeds maximum length of ${MAX_CUSTOMER_NOTE_LENGTH} characters.`,
        },
      };
    }
    cleanNote = trimmed;
  }

  // Critical factual-integrity check: must have at least one confirmed aspect or a note
  if (validatedAspects.length === 0 && cleanNote === null) {
    return {
      ok: false,
      result: {
        ok: false,
        code: "NO_FACTUAL_INPUT",
        error: "Select at least one experience aspect or provide a short note.",
      },
    };
  }

  // Validate optional businessName
  let cleanBusinessName =
    input.language === "hinglish" ? "yahan" : "this place";
  if (input.businessName !== undefined) {
    if (typeof input.businessName !== "string") {
      return {
        ok: false,
        result: { ok: false, code: "INVALID_INPUT", error: "businessName must be a string." },
      };
    }
    if (CONTROL_CHARS_REGEX.test(input.businessName)) {
      return {
        ok: false,
        result: {
          ok: false,
          code: "INVALID_INPUT",
          error: "businessName cannot contain control characters.",
        },
      };
    }
    const trimmedBiz = input.businessName.trim();
    if (trimmedBiz.length > MAX_BUSINESS_NAME_LENGTH) {
      return {
        ok: false,
        result: {
          ok: false,
          code: "INVALID_INPUT",
          error: `businessName exceeds ${MAX_BUSINESS_NAME_LENGTH} characters.`,
        },
      };
    }
    if (trimmedBiz) {
      cleanBusinessName = trimmedBiz;
    }
  }

  // Validate excludeIds
  const excludeSet = new Set<string>();
  if (input.excludeIds !== undefined) {
    if (!Array.isArray(input.excludeIds)) {
      return {
        ok: false,
        result: { ok: false, code: "INVALID_INPUT", error: "excludeIds must be an array." },
      };
    }
    for (const id of input.excludeIds) {
      if (typeof id !== "string") {
        return {
          ok: false,
          result: { ok: false, code: "INVALID_INPUT", error: "excludeIds entries must be strings." },
        };
      }
      if (id.trim()) excludeSet.add(id.trim());
    }
  }

  let normalizedSeed: number | null = null;
  if (input.selectionSeed !== undefined) {
    if (typeof input.selectionSeed !== "number" || !Number.isFinite(input.selectionSeed)) {
      return {
        ok: false,
        result: { ok: false, code: "INVALID_INPUT", error: "selectionSeed must be a finite number." },
      };
    }
    normalizedSeed = input.selectionSeed >>> 0;
  }

  let rng: (() => number) | null = null;
  if (input.random !== undefined) {
    if (typeof input.random !== "function") {
      return {
        ok: false,
        result: { ok: false, code: "INVALID_INPUT", error: "random must be a function." },
      };
    }
    rng = input.random;
  }

  return {
    ok: true,
    data: {
      category: input.category,
      language: input.language,
      tone: normalizedTone,
      length: normalizedLength,
      businessName: cleanBusinessName,
      aspects: validatedAspects,
      customerNote: cleanNote,
      excludeIds: excludeSet,
      selectionSeed: normalizedSeed,
      random: rng,
    },
  };
}

function applySingleValueAspectWording(
  pattern: string,
  language: ReviewLanguage,
): string {
  if (language === "en") {
    return pattern
      .replace(/and really appreciated \{\{aspects_phrase\}\}/g, "and felt it offered good value for money")
      .replace(/and was happy with \{\{aspects_phrase\}\}/g, "and felt I got good value for what I paid")
      .replace(/and was pleased with \{\{aspects_phrase\}\}/g, "and felt the overall experience was worth the price")
      .replace(/and was genuinely happy with \{\{aspects_phrase\}\}/g, "and felt it gave solid value for money overall")
      .replace(/and was quite satisfied with \{\{aspects_phrase\}\}/g, "and found it to be genuinely good value for money")
      .replace(/and appreciated \{\{aspects_phrase\}\} during my visit/g, "and felt it offered good value for money")
      .replace(/and appreciated \{\{aspects_phrase\}\} from start to finish/g, "and felt the whole experience was worth the price")
      .replace(/and appreciated \{\{aspects_phrase\}\} overall/g, "and felt it offered great value overall")
      .replace(/and liked \{\{aspects_phrase\}\} in particular/g, "and felt the overall experience was worth what I paid")
      .replace(/and especially liked \{\{aspects_phrase\}\}/g, "and especially appreciated the value for money")
      .replace(/and found \{\{aspects_phrase\}\} worth mentioning/g, "and felt it offered good value for money")
      .replace(/and thought \{\{aspects_phrase\}\} stood out/g, "and thought the value for money really stood out")
      .replace(/and came away impressed by \{\{aspects_phrase\}\}/g, "and came away feeling it was worth the price")
      .replace(/and felt \{\{aspects_phrase\}\} made a real difference/g, "and felt the value for money made it worthwhile")
      .replace(/and wanted to share how much I liked \{\{aspects_phrase\}\} during my visit/g, "and felt it offered good value for money during my visit")
      .replace(/and appreciated how \{\{aspects_phrase\}\} turned out/g, "and felt it offered good value for what I paid")
      .replace(/and wanted to share that \{\{aspects_phrase\}\} worked well for me/g, "and felt the overall experience was worth the price")
      .replace(/was glad to see \{\{aspects_phrase\}\} handled (?:well|properly)/g, "felt it offered good value for money")
      .replace(/came away happy with \{\{aspects_phrase\}\}/g, "came away feeling it offered good value for money")
      .replace(/, especially \{\{aspects_phrase\}\}/g, " — it offered good value for money")
      .replace(/(^|[.!?]\s+)\{\{aspects_phrase\}\} stood out during my visit\./g, "$1The overall experience was worth the price.")
      .replace(/(^|[.!?]\s+)\{\{aspects_phrase\}\} stood out for me\./g, "$1The overall experience felt worth what I paid.")
      .replace(/(—\s+)\{\{aspects_phrase\}\} made the visit worthwhile\./g, "$1it offered really good value for money.")
      .replace(/(^|[.!?]\s+)\{\{aspects_phrase\}\} went smoothly\./g, "$1It offered good value for money.")
      .replace(/(—\s+)\{\{aspects_phrase\}\} turned out well\./g, "$1good value for money overall.")
      .replace(/, liked \{\{aspects_phrase\}\}\./g, " — offered good value for money.")
      .replace(/and really liked \{\{aspects_phrase\}\}/g, "and felt it offered good value for money")
      .replace(/and appreciated \{\{aspects_phrase\}\}\./g, "and felt it offered good value for money.")
      .replace(/\bEnjoyed \{\{aspects_phrase\}\} at \{\{business_name\}\}\./g, "Felt {{business_name}} offered good value for money.")
      .replace(/\bLiked \{\{aspects_phrase\}\} at \{\{business_name\}\}\./g, "Felt {{business_name}} offered good value for what I paid.")
      .replace(/\bAppreciated \{\{aspects_phrase\}\} at \{\{business_name\}\}\./g, "Felt {{business_name}} offered good value for money.")
      .replace(/\bAppreciated \{\{aspects_phrase\}\} during my stay at \{\{business_name\}\}\./g, "Felt my stay at {{business_name}} was good value for money.")
      .replace(/\bPleased with \{\{aspects_phrase\}\} at \{\{business_name\}\}\./g, "Felt {{business_name}} was worth what I paid.")
      .replace(/\bI really appreciated \{\{aspects_phrase\}\}\./g, "It offers good value for money.")
      .replace(/I really appreciated \{\{aspects_phrase\}\}/g, "I felt it offered good value for money")
      .replace(/I was genuinely happy with \{\{aspects_phrase\}\}/g, "I felt I got good value for what I paid")
      .replace(/I was pleased with \{\{aspects_phrase\}\}/g, "I felt the overall experience was worth the price")
      .replace(/I found \{\{aspects_phrase\}\} worth noting/g, "I felt the experience was worth what I paid")
      .replace(/\bI was happy with \{\{aspects_phrase\}\}\./g, "I felt I got good value for what I paid.")
      .replace(/\bI was pleased with \{\{aspects_phrase\}\}\./g, "The overall experience was worth the price.")
      .replace(/\bI was genuinely happy with \{\{aspects_phrase\}\}\./g, "Overall, it offers solid value for money.")
      .replace(/\bI was quite satisfied with \{\{aspects_phrase\}\}\./g, "I felt the experience was worth what I paid.")
      .replace(/\bI appreciated \{\{aspects_phrase\}\} during my visit\./g, "It genuinely felt like good value for money.")
      .replace(/\bI appreciated \{\{aspects_phrase\}\} overall\./g, "It genuinely offers good value for money.")
      .replace(/\bI appreciated \{\{aspects_phrase\}\} from start to finish\./g, "The experience felt worth the price overall.")
      .replace(/\bI liked \{\{aspects_phrase\}\} in particular\./g, "It offers really good value for money.")
      .replace(/\bI especially liked \{\{aspects_phrase\}\}\./g, "Good value for money overall.")
      .replace(/\bI found \{\{aspects_phrase\}\} worth mentioning\./g, "I felt I got good value for what I paid.")
      .replace(/\bI thought \{\{aspects_phrase\}\} stood out\./g, "The value for money stood out here.")
      .replace(/\bI came away impressed by \{\{aspects_phrase\}\}\./g, "The overall experience felt worth the price.")
      .replace(/\bI felt \{\{aspects_phrase\}\} made a real difference\./g, "It really offers good value for money.")
      .replace(/\bI really appreciated \{\{aspects_phrase\}\}, which/g, "I felt it offered good value for money, which")
      .replace(/\bWhat stood out most(?: for me)? was \{\{aspects_phrase\}\},/g, "What stood out most was the value for money,")
      .replace(/\bWhat stood out right away was \{\{aspects_phrase\}\}, which/g, "It offered good value for money right away, which")
      .replace(/\bI was particularly (?:pleased|happy|satisfied) with \{\{aspects_phrase\}\}, and/g, "I felt it offered good value for money, and")
      .replace(/\bGetting \{\{aspects_phrase\}\} right\b/g, "Getting good value for money")
      .replace(/\bHaving \{\{aspects_phrase\}\} handled so well\b/g, "Getting good value for money")
      .replace(/\bHaving \{\{aspects_phrase\}\} done with steady attention\b/g, "Feeling I got good value for what I paid")
      .replace(/\bHaving \{\{aspects_phrase\}\} handled properly\b/g, "Getting solid value for money")
      .replace(/\bSeeing \{\{aspects_phrase\}\} handled with real care\b/g, "Feeling the meal was worth the price")
      .replace(/\bSeeing \{\{aspects_phrase\}\} come together without confusion\b/g, "Getting good value for money")
      .replace(/\bEnjoying \{\{aspects_phrase\}\} without any rush\b/g, "Feeling the visit was worth the price")
      .replace(/\bI noticed how consistently \{\{aspects_phrase\}\} held up\b/g, "I felt it offered consistent value for money")
      .replace(/\bI noticed how thoughtfully \{\{aspects_phrase\}\} was handled\b/g, "I felt I got good value for what I paid")
      .replace(/\bI noticed right away how well \{\{aspects_phrase\}\} came together\b/g, "I felt right away that it was good value for money")
      .replace(/\bI noticed right away how reliably \{\{aspects_phrase\}\} was managed\b/g, "I felt right away that it offered good value for money")
      .replace(/\bFor me, \{\{aspects_phrase\}\} really (?:elevated|set|showed)\b/g, "For me, the value for money really stood out and")
      .replace(/\bFor me, \{\{aspects_phrase\}\} (?:made the biggest difference|stood out as the clearest strength here)\b/g, "For me, the overall experience was worth what I paid")
      .replace(/\bI came away impressed by \{\{aspects_phrase\}\}, which/g, "I came away feeling it offered good value for money, which")
      .replace(/\bI was genuinely impressed by \{\{aspects_phrase\}\}, which/g, "I felt it gave genuine value for money, which")
      .replace(/\bI especially noticed \{\{aspects_phrase\}\}, and/g, "I felt it offered good value for money, and")
      .replace(/\bThe highlight for me was \{\{aspects_phrase\}\}, and/g, "The overall experience felt worth what I paid, and")
      .replace(/\{\{aspects_phrase\}\} stood out (?:as a clear strong point|right away)\b/g, "the value for money stood out clearly")
      .replace(/\bI was glad to see \{\{aspects_phrase\}\} (?:done|handled) (?:well|with care)\b/g, "I felt it offered good value for money")
      .replace(/\bI really liked \{\{aspects_phrase\}\}, and/g, "I felt it offered good value for money, and")
      .replace(/\bWhat worked (?:so well|best) was \{\{aspects_phrase\}\},/g, "It offered good value for money,")
      .replace(/\bBetween \{\{aspects_phrase\}\} and the fact that\b/g, "Between the solid value for money and the fact that")
      .replace(/\bNot only did \{\{aspects_phrase\}\} (?:impress me|hit the mark|turn out well|meet expectations), but also\b/g, "Not only did it offer good value for money, but also")
      .replace(/\{\{aspects_phrase\}\} (?:made a strong (?:first )?impression|set a great tone)/g, "the overall value for money stood out")
      .replace(/\bWe enjoyed \{\{aspects_phrase\}\} from the start\b/g, "We felt it was worth the price from the start")
      .replace(/\bI appreciated \{\{aspects_phrase\}\} (?:throughout|from the start)/g, "I felt it offered good value for money");
  }

  return pattern
    .replace(/\bAur \{\{aspects_phrase\}\} kaafi pasand aaya\./g, "Experience bilkul value for money laga.")
    .replace(/\baur \{\{aspects_phrase\}\} kaafi pasand aaya\b/g, "aur experience bilkul value for money laga")
    .replace(/\bKhaas kar \{\{aspects_phrase\}\} accha laga\b/g, "Paise ke hisaab se value for money kaafi accha mila")
    .replace(/\bkhaas kar \{\{aspects_phrase\}\} accha laga\b/g, "aur paise ke hisaab se value for money kaafi accha mila")
    .replace(/\bYahan \{\{aspects_phrase\}\} (?:kaafi sahi|bahut accha) laga\b/g, "Yahan experience bilkul value for money laga")
    .replace(/\byahan \{\{aspects_phrase\}\} (?:kaafi sahi|bahut accha|kaafi accha) laga\b/g, "yahan overall experience bilkul value for money laga")
    .replace(/\byahan \{\{aspects_phrase\}\} bahut pasand aaya\b/g, "yahan paise ke hisaab se value for money kaafi accha mila")
    .replace(/\bmujhe \{\{aspects_phrase\}\} kaafi impressive laga\b/g, "mujhe overall experience bilkul value for money laga")
    .replace(/\bYahan \{\{aspects_phrase\}\} sabse zyada pasand aaya\b/g, "Yahan overall experience kaafi value for money laga")
    .replace(/\byahan \{\{aspects_phrase\}\} sabse zyada pasand aaya\b/g, "yahan overall experience kaafi value for money laga")
    .replace(/\bMujhe yahan \{\{aspects_phrase\}\} kaafi accha laga\b/g, "Mujhe yahan ka overall experience bilkul value for money laga")
    .replace(/\bmujhe yahan \{\{aspects_phrase\}\} kaafi sahi laga\b/g, "mujhe yahan ka overall experience kaafi value for money laga")
    .replace(/\bMujhe yahan \{\{aspects_phrase\}\} kaafi sahi laga\b/g, "Mujhe yahan ka overall experience kaafi value for money laga")
    .replace(/\bMujhe personally \{\{aspects_phrase\}\} kaafi accha laga\b/g, "Mujhe personally yeh jagah kaafi value for money lagi")
    .replace(/\bmujhe personally \{\{aspects_phrase\}\} kaafi accha laga\b/g, "mujhe personally yeh jagah kaafi value for money lagi")
    .replace(/\baur \{\{aspects_phrase\}\} bhi kaafi accha raha\b/g, "aur overall experience bilkul value for money raha")
    .replace(/\bSach kahun toh \{\{aspects_phrase\}\} kaafi accha laga\b/g, "Sach kahun toh overall experience bilkul value for money tha")
    .replace(/\b(?:Yahan|Wahan) \{\{aspects_phrase\}\} kaafi sahi laga/g, "Overall experience bilkul value for money laga")
    .replace(/\b(?:Yahan|Wahan) \{\{aspects_phrase\}\} kaafi accha laga/g, "Yahan paise ke hisaab se value for money kaafi accha mila")
    .replace(/\bMujhe \{\{aspects_phrase\}\} sabse zyada pasand aaya/g, "Mujhe overall experience bilkul value for money laga")
    .replace(/\b(?:Yahan|Mujhe) \{\{aspects_phrase\}\} itn[ae] (?:dhang se|clear aur)/g, "Yahan paise ke hisaab se value for money kaafi")
    .replace(/\{\{aspects_phrase\}\} dekh kar/g, "value for money dekh kar");
}

const HINGLISH_FEMININE_ASPECTS = new Set([
  "cleanliness",
  "coffee",
  "service",
  "freshness",
  "styling",
  "consultation",
  "communication",
  "delivery",
  "product_quality",
]);

function applyHinglishAspectAgreement(pattern: string, aspects: readonly string[]): string {
  if (aspects.length >= 2) {
    const pluralModifier = aspects.length === 2 ? "dono " : "";
    return pattern
      .replace(/\{\{aspects_phrase\}\} bhi kaafi accha raha\b/g, "{{aspects_phrase}} bhi kaafi acche rahe")
      .replace(/\{\{aspects_phrase\}\} kaafi accha raha\b/g, `{{aspects_phrase}} ${pluralModifier}kaafi acche rahe`)
      .replace(/\{\{aspects_phrase\}\} kaafi accha laga\b/g, `{{aspects_phrase}} ${pluralModifier}kaafi acche lage`)
      .replace(/\{\{aspects_phrase\}\} kaafi sahi laga\b/g, `{{aspects_phrase}} ${pluralModifier}kaafi sahi lage`)
      .replace(/\{\{aspects_phrase\}\} bahut accha laga\b/g, `{{aspects_phrase}} ${pluralModifier}bahut acche lage`)
      .replace(/\{\{aspects_phrase\}\} kaafi pasand aaya\b/g, `{{aspects_phrase}} ${pluralModifier}kaafi pasand aaye`)
      .replace(/\{\{aspects_phrase\}\} sabse zyada pasand aaya\b/g, `{{aspects_phrase}} ${pluralModifier}sabse zyada pasand aaye`)
      .replace(/\{\{aspects_phrase\}\} bahut pasand aaya\b/g, `{{aspects_phrase}} ${pluralModifier}bahut pasand aaye`)
      .replace(/\{\{aspects_phrase\}\} kaafi impressive laga\b/g, `{{aspects_phrase}} ${pluralModifier}kaafi impressive lage`)
      .replace(/\{\{aspects_phrase\}\} badhiya tha\b/g, `{{aspects_phrase}} ${pluralModifier}badhiya the`)
      .replace(/\{\{aspects_phrase\}\} neat raha\b/g, `{{aspects_phrase}} ${pluralModifier}neat rahe`)
      .replace(/\{\{aspects_phrase\}\} clear raha\b/g, `{{aspects_phrase}} ${pluralModifier}clear rahe`)
      .replace(/\{\{aspects_phrase\}\} bilkul sahi raha\b/g, `{{aspects_phrase}} ${pluralModifier}bilkul sahi rahe`)
      .replace(/\{\{aspects_phrase\}\} bilkul sahi tha\b/g, `{{aspects_phrase}} ${pluralModifier}bilkul sahi the`)
      .replace(/\{\{aspects_phrase\}\} kaafi balanced laga\b/g, `{{aspects_phrase}} ${pluralModifier}kaafi balanced lage`);
  }

  if (aspects.length === 1 && HINGLISH_FEMININE_ASPECTS.has(aspects[0])) {
    return pattern
      .replace(/\{\{aspects_phrase\}\} bhi kaafi accha raha\b/g, "{{aspects_phrase}} bhi kaafi acchi rahi")
      .replace(/\{\{aspects_phrase\}\} kaafi accha raha\b/g, "{{aspects_phrase}} kaafi acchi rahi")
      .replace(/\{\{aspects_phrase\}\} kaafi accha laga\b/g, "{{aspects_phrase}} kaafi acchi lagi")
      .replace(/\{\{aspects_phrase\}\} kaafi sahi laga\b/g, "{{aspects_phrase}} kaafi sahi lagi")
      .replace(/\{\{aspects_phrase\}\} bahut accha laga\b/g, "{{aspects_phrase}} bahut acchi lagi")
      .replace(/\{\{aspects_phrase\}\} kaafi pasand aaya\b/g, "{{aspects_phrase}} kaafi pasand aayi")
      .replace(/\{\{aspects_phrase\}\} sabse zyada pasand aaya\b/g, "{{aspects_phrase}} sabse zyada pasand aayi")
      .replace(/\{\{aspects_phrase\}\} bahut pasand aaya\b/g, "{{aspects_phrase}} bahut pasand aayi")
      .replace(/\{\{aspects_phrase\}\} kaafi impressive laga\b/g, "{{aspects_phrase}} kaafi impressive lagi")
      .replace(/\{\{aspects_phrase\}\} badhiya tha\b/g, "{{aspects_phrase}} badhiya thi")
      .replace(/\{\{aspects_phrase\}\} neat raha\b/g, "{{aspects_phrase}} neat rahi")
      .replace(/\{\{aspects_phrase\}\} clear raha\b/g, "{{aspects_phrase}} clear rahi")
      .replace(/\{\{aspects_phrase\}\} bilkul sahi raha\b/g, "{{aspects_phrase}} bilkul sahi rahi")
      .replace(/\{\{aspects_phrase\}\} bilkul sahi tha\b/g, "{{aspects_phrase}} bilkul sahi thi")
      .replace(/\{\{aspects_phrase\}\} kaafi balanced laga\b/g, "{{aspects_phrase}} kaafi balanced lagi");
  }

  return pattern;
}

function capitalizeLeading(text: string): string {
  if (!text) return text;
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function renderTemplateDraft(
  template: ReviewTemplate,
  data: NormalizedReviewInput,
): string {
  let aspectsPhrase = formatConfirmedAspectsPhrase(
    data.category,
    data.aspects,
    data.language,
  );
  const noteText = data.customerNote ?? "";
  const useLongPattern =
    data.length === "long" &&
    typeof template.longPattern === "string" &&
    template.longPattern.trim().length > 0;
  let pattern = useLongPattern ? template.longPattern! : template.pattern;

  if (data.aspects.length === 1 && data.aspects[0] === "value") {
    pattern = applySingleValueAspectWording(pattern, data.language);
  } else if (data.language === "hinglish" && template.requiresAspects) {
    pattern = applyHinglishAspectAgreement(pattern, data.aspects);
  }

  // Ensure English singular/plural subject-verb agreement if any template uses `{{aspects_phrase}} was`
  if (data.language === "en" && isPluralAspectsSelection(data.aspects)) {
    pattern = pattern.replace(/\{\{aspects_phrase\}\}\s+was\b/g, "{{aspects_phrase}} were");
  }

  // Cleanly handle sentence-boundary punctuation around {{customer_note}} without mutating note content
  const noteEndsWithSentencePunct = /[.!?]$/.test(noteText);
  if (noteText) {
    pattern = pattern.replace(/\{\{customer_note\}\}\./g, () =>
      noteEndsWithSentencePunct ? "{{customer_note}}" : "{{customer_note}}.",
    );
    pattern = pattern.replace(/\{\{customer_note\}\}(?=\s+[A-Z])/g, () =>
      noteEndsWithSentencePunct ? "{{customer_note}}" : "{{customer_note}}.",
    );
  }

  // Hinglish oblique inflection when "staff ka behaviour" precedes a Hindi postposition
  if (data.language === "hinglish" && /\bstaff ka behaviour$/.test(aspectsPhrase)) {
    pattern = pattern.replace(
      /\{\{aspects_phrase\}\}(?=\s+(?:par|se|ne|ko|ka|ki|ke)\b)/g,
      () => aspectsPhrase.replace(/\bstaff ka behaviour$/, "staff ke behaviour"),
    );
  }

  // Capitalize {{aspects_phrase}} when it starts the draft or follows sentence-ending punctuation
  pattern = pattern.replace(/(^|[.!?]\s+)\{\{aspects_phrase\}\}/g, (_, prefix: string) =>
    `${prefix}${capitalizeLeading(aspectsPhrase)}`,
  );

  return pattern
    .replace(
      /\{\{(business_name|aspects_phrase|customer_note)\}\}/g,
      (_, key: string) => {
        if (key === "business_name") return data.businessName;
        if (key === "aspects_phrase") return aspectsPhrase;
        if (key === "customer_note") return noteText;
        return "";
      },
    )
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

export function generateReviewDraft(
  input: GenerateReviewInput,
  library: readonly ReviewTemplate[] = STARTER_TEMPLATES,
): GenerateReviewResult {
  const validated = validateAndNormalizeInput(input);
  if (!validated.ok) {
    return validated.result;
  }

  const data = validated.data;
  const hasAspects = data.aspects.length > 0;
  const hasNote = data.customerNote !== null;

  // Filter strictly by category, language, optional tone/length, and factual requirements
  const baseEligible = library.filter((t) => {
    if (t.category !== data.category || t.language !== data.language) {
      return false;
    }
    if (data.tone !== null && t.tone !== data.tone) {
      return false;
    }
    if (data.length === "long") {
      if (!t.longPattern) return false;
    }
    if (t.requiresAspects && !hasAspects) return false;
    if (t.requiresNote && !hasNote) return false;
    if (t.allowedAspects && t.allowedAspects.length > 0) {
      const selectedSet = new Set(data.aspects);
      if (!t.allowedAspects.every((a) => selectedSet.has(a))) return false;
    }
    return true;
  });

  // Prefer templates that use both aspects and note when both are supplied
  const exactModeMatches = baseEligible.filter(
    (t) => t.requiresAspects === hasAspects && t.requiresNote === hasNote,
  );
  const eligible = exactModeMatches.length > 0 ? exactModeMatches : baseEligible;

  if (eligible.length === 0) {
    return {
      ok: false,
      code: "NO_ELIGIBLE_TEMPLATE",
      error: "No matching review template is available for the selected options.",
    };
  }

  let selected: ReviewTemplate;
  if (data.selectionSeed !== null && data.random === null) {
    const shuffled = shuffleSeeded(eligible, data.selectionSeed);
    const remaining = shuffled.filter((t) => !data.excludeIds.has(t.id));
    if (remaining.length === 0) {
      return {
        ok: false,
        code: "EXCLUSION_EXHAUSTED",
        error: "All matching templates for this session have been shown. Reset exclusions to continue.",
        availableCount: eligible.length,
      };
    }
    selected = remaining[0];
  } else {
    const remaining = eligible.filter((t) => !data.excludeIds.has(t.id));
    if (remaining.length === 0) {
      return {
        ok: false,
        code: "EXCLUSION_EXHAUSTED",
        error: "All matching templates for this session have been shown. Reset exclusions to continue.",
        availableCount: eligible.length,
      };
    }

    const rawRand = (data.random ?? cryptoRandomFloat)();
    const clamped = Number.isFinite(rawRand)
      ? Math.min(Math.max(rawRand, 0), 0.999999999999)
      : 0;
    const index = Math.floor(clamped * remaining.length);
    selected = remaining[index];
  }

  return {
    ok: true,
    templateId: selected.id,
    draft: renderTemplateDraft(selected, data),
    category: data.category,
    language: data.language,
    tone: selected.tone,
    length: data.length,
    usedAspects: selected.requiresAspects ? [...data.aspects] : [],
  };
}
