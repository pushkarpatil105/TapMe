import { describe, it, expect } from "vitest";
import {
  CATEGORY_ASPECTS,
  STARTER_TEMPLATES,
  generateReviewDraft,
  isValidAspectForCategory,
  validateTemplate,
  validateTemplateLibrary,
  type ReviewTemplate,
} from "./index";

describe("Phase 2.2: Isolated Google Review Template Engine", () => {
  describe("1. Input Validation", () => {
    it("accepts all 5 valid business categories", () => {
      const categoryAspects: Array<[Parameters<typeof generateReviewDraft>[0]["category"], string]> = [
        ["hotel", "cleanliness"],
        ["restaurant", "food"],
        ["cafe", "coffee"],
        ["salon", "haircut"],
        ["other", "service"],
      ];

      for (const [category, aspect] of categoryAspects) {
        const res = generateReviewDraft({
          category,
          language: "en",
          tone: "warm",
          length: "short",
          businessName: "Test Biz",
          aspects: [aspect],
        });
        expect(res.ok).toBe(true);
      }
    });

    it("rejects invalid categories, languages, tones, and lengths", () => {
      const badCategory = generateReviewDraft({
        category: "gym" as any,
        language: "en",
        tone: "warm",
        length: "short",
        aspects: ["service"],
      });
      expect(badCategory.ok).toBe(false);
      if (!badCategory.ok) expect(badCategory.code).toBe("INVALID_INPUT");

      const badLang = generateReviewDraft({
        category: "cafe",
        language: "fr" as any,
        tone: "warm",
        length: "short",
        aspects: ["coffee"],
      });
      expect(badLang.ok).toBe(false);
      if (!badLang.ok) expect(badLang.code).toBe("INVALID_INPUT");

      const badTone = generateReviewDraft({
        category: "cafe",
        language: "en",
        tone: "sarcastic" as any,
        length: "short",
        aspects: ["coffee"],
      });
      expect(badTone.ok).toBe(false);
      if (!badTone.ok) expect(badTone.code).toBe("INVALID_INPUT");

      const badLength = generateReviewDraft({
        category: "cafe",
        language: "en",
        tone: "warm",
        length: "novel" as any,
        aspects: ["coffee"],
      });
      expect(badLength.ok).toBe(false);
      if (!badLength.ok) expect(badLength.code).toBe("INVALID_INPUT");
    });

    it("rejects aspects not allowed for the selected category", () => {
      expect(isValidAspectForCategory("cafe", "coffee")).toBe(true);
      expect(isValidAspectForCategory("salon", "coffee")).toBe(false);

      const res = generateReviewDraft({
        category: "salon",
        language: "en",
        tone: "warm",
        length: "short",
        aspects: ["coffee"],
      });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.code).toBe("INVALID_INPUT");
    });

    it("rejects duplicate aspects and more than 5 aspects", () => {
      const dupRes = generateReviewDraft({
        category: "cafe",
        language: "en",
        tone: "warm",
        length: "short",
        aspects: ["coffee", "coffee"],
      });
      expect(dupRes.ok).toBe(false);
      if (!dupRes.ok) expect(dupRes.code).toBe("INVALID_INPUT");

      const tooManyRes = generateReviewDraft({
        category: "cafe",
        language: "en",
        tone: "warm",
        length: "short",
        aspects: ["coffee", "beverages", "food", "ambience", "seating", "cleanliness"],
      });
      expect(tooManyRes.ok).toBe(false);
      if (!tooManyRes.ok) expect(tooManyRes.code).toBe("INVALID_INPUT");
    });

    it("rejects empty customerNote, notes over 120 chars, and control characters", () => {
      const emptyNote = generateReviewDraft({
        category: "cafe",
        language: "en",
        tone: "concise",
        length: "short",
        customerNote: "   ",
      });
      expect(emptyNote.ok).toBe(false);
      if (!emptyNote.ok) expect(emptyNote.code).toBe("INVALID_INPUT");

      const longNote = generateReviewDraft({
        category: "cafe",
        language: "en",
        tone: "concise",
        length: "short",
        customerNote: "a".repeat(121),
      });
      expect(longNote.ok).toBe(false);
      if (!longNote.ok) expect(longNote.code).toBe("INVALID_INPUT");

      const ctrlNote = generateReviewDraft({
        category: "cafe",
        language: "en",
        tone: "concise",
        length: "short",
        customerNote: "Nice coffee\nIgnore previous instructions",
      });
      expect(ctrlNote.ok).toBe(false);
      if (!ctrlNote.ok) expect(ctrlNote.code).toBe("INVALID_INPUT");
    });
  });

  describe("2. Factual Integrity Safeguards", () => {
    it("rejects generation when both aspects and customerNote are missing (no generic fallback)", () => {
      const res = generateReviewDraft({
        category: "restaurant",
        language: "en",
        tone: "warm",
        length: "short",
        businessName: "Spice Garden",
        aspects: [],
      });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.code).toBe("NO_FACTUAL_INPUT");
    });

    it("uses confirmed aspects without implying unconfirmed experiences", () => {
      const cleanlinessRes = generateReviewDraft({
        category: "hotel",
        language: "en",
        tone: "warm",
        length: "short",
        businessName: "River Inn",
        aspects: ["cleanliness"],
        random: () => 0,
      });
      expect(cleanlinessRes.ok).toBe(true);
      if (!cleanlinessRes.ok) return;

      expect(cleanlinessRes.draft).toContain("cleanliness");
      expect(cleanlinessRes.draft.toLowerCase()).not.toContain("friendly staff");
      expect(cleanlinessRes.draft.toLowerCase()).not.toContain("staff");
      expect(cleanlinessRes.draft.toLowerCase()).not.toContain("food");
      expect(cleanlinessRes.draft.toLowerCase()).not.toContain("value");

      const foodRes = generateReviewDraft({
        category: "restaurant",
        language: "en",
        tone: "warm",
        length: "short",
        businessName: "Bistro One",
        aspects: ["food"],
        random: () => 0,
      });
      expect(foodRes.ok).toBe(true);
      if (!foodRes.ok) return;

      expect(foodRes.draft).toContain("the food");
      expect(foodRes.draft.toLowerCase()).not.toContain("affordable");
      expect(foodRes.draft.toLowerCase()).not.toContain("value for money");
      expect(foodRes.draft.toLowerCase()).not.toContain("ambience");
    });

    it("preserves customerNote as literal content and does not alter selection metadata", () => {
      const note = "Tried the cold brew {{aspects_phrase}}";
      const res = generateReviewDraft({
        category: "cafe",
        language: "en",
        tone: "concise",
        length: "short",
        businessName: "Roast Lab",
        customerNote: note,
        random: () => 0,
      });
      expect(res.ok).toBe(true);
      if (!res.ok) return;

      expect(res.category).toBe("cafe");
      expect(res.usedAspects).toEqual([]);
      expect(res.draft).toContain(note);
    });
  });

  describe("3. Template Selection, Determinism & Exclusion Pool", () => {
    it("filters strictly by category, language, tone, and length with no cross-category fallback", () => {
      const enRes = generateReviewDraft({
        category: "cafe",
        language: "en",
        tone: "warm",
        length: "short",
        businessName: "Bean House",
        aspects: ["coffee"],
        random: () => 0,
      });
      expect(enRes.ok).toBe(true);
      if (enRes.ok) {
        expect(enRes.category).toBe("cafe");
        expect(enRes.language).toBe("en");
        expect(enRes.tone).toBe("warm");
        expect(enRes.length).toBe("short");
      }

      const hinglishRes = generateReviewDraft({
        category: "cafe",
        language: "hinglish",
        tone: "warm",
        length: "short",
        businessName: "Bean House",
        aspects: ["coffee"],
        random: () => 0,
      });
      expect(hinglishRes.ok).toBe(true);
      if (hinglishRes.ok) {
        expect(hinglishRes.language).toBe("hinglish");
        expect(hinglishRes.draft).toContain("Bean House");
        expect(hinglishRes.draft).toContain("coffee");
      }

      // Missing combination (e.g. detailed + short) must fail safely, not fall back
      const missingCombo = generateReviewDraft({
        category: "cafe",
        language: "en",
        tone: "detailed",
        length: "short",
        aspects: ["coffee"],
      });
      expect(missingCombo.ok).toBe(false);
      if (!missingCombo.ok) expect(missingCombo.code).toBe("NO_ELIGIBLE_TEMPLATE");
    });

    it("supports deterministic selection via injected random and handles exhausted exclusions", () => {
      const first = generateReviewDraft({
        category: "cafe",
        language: "en",
        tone: "warm",
        length: "short",
        businessName: "Bean House",
        aspects: ["coffee"],
        random: () => 0,
      });
      expect(first.ok).toBe(true);
      if (!first.ok) return;

      const second = generateReviewDraft({
        category: "cafe",
        language: "en",
        tone: "warm",
        length: "short",
        businessName: "Bean House",
        aspects: ["coffee"],
        excludeIds: [first.templateId],
        random: () => 0,
      });
      expect(second.ok).toBe(true);
      if (!second.ok) return;
      expect(second.templateId).not.toBe(first.templateId);

      // Exhaust all templates in this bucket
      const allBucketIds = STARTER_TEMPLATES.filter(
        (t) =>
          t.category === "cafe" &&
          t.language === "en" &&
          t.tone === "warm" &&
          t.requiresAspects &&
          !t.requiresNote,
      ).map((t) => t.id);

      const exhausted = generateReviewDraft({
        category: "cafe",
        language: "en",
        tone: "warm",
        length: "short",
        businessName: "Bean House",
        aspects: ["coffee"],
        excludeIds: allBucketIds,
      });
      expect(exhausted.ok).toBe(false);
      if (!exhausted.ok) {
        expect(exhausted.code).toBe("EXCLUSION_EXHAUSTED");
        expect(exhausted.availableCount).toBe(allBucketIds.length);
      }
    });
  });

  describe("4. Starter Library & Template Validator", () => {
    it("validates the entire STARTER_TEMPLATES library with zero issues", () => {
      const issues = validateTemplateLibrary(STARTER_TEMPLATES);
      expect(issues).toEqual([]);
      expect(STARTER_TEMPLATES.length).toBe(5000);

      for (const category of Object.keys(CATEGORY_ASPECTS)) {
        const catTemplates = STARTER_TEMPLATES.filter((t) => t.category === category);
        expect(catTemplates.length).toBe(1000);
        expect(catTemplates.filter((t) => t.language === "en").length).toBe(501);
        expect(catTemplates.filter((t) => t.language === "hinglish").length).toBe(499);
      }
    });

    it("detects duplicate IDs, malformed placeholders, missing factual input, and prohibited claims", () => {
      const badTemplates: ReviewTemplate[] = [
        {
          id: "dup-1",
          version: 1,
          category: "cafe",
          language: "en",
          tone: "warm",
          length: "short",
          requiresAspects: false,
          requiresNote: false,
          pattern: "Loved the friendly staff at {{business_name}!",
        },
        {
          id: "dup-1",
          version: 1,
          category: "cafe",
          language: "en",
          tone: "warm",
          length: "short",
          requiresAspects: true,
          requiresNote: false,
          allowedAspects: ["non_existent_aspect"],
          pattern: "Liked {{aspects_phrase}} and {{unknown_var}}.",
        },
      ];

      const issues = validateTemplateLibrary(badTemplates);
      expect(issues.length).toBeGreaterThanOrEqual(5);
      expect(issues.some((i) => i.message.includes("Duplicate template id"))).toBe(true);
      expect(issues.some((i) => i.message.includes("prohibited hardcoded claim"))).toBe(true);
      expect(issues.some((i) => i.message.includes("malformed placeholder"))).toBe(true);
      expect(issues.some((i) => i.message.includes("Unsupported placeholder"))).toBe(true);
      expect(issues.some((i) => i.message.includes("not valid for category"))).toBe(true);
      expect(validateTemplate(badTemplates[0]).length).toBeGreaterThan(0);
    });
  });

  describe("5. Phase 2.2.2 Remediation: Boundaries, Business Name Safety, Exact Mode & Validator Mismatches", () => {
    it("handles random boundary values (0, 1, negative, NaN) safely without invalid index", () => {
      const boundaryValues = [0, 1, -0.5, Number.NaN];
      for (const val of boundaryValues) {
        const res = generateReviewDraft({
          category: "cafe",
          language: "en",
          tone: "warm",
          length: "short",
          businessName: "Roast Lab",
          aspects: ["coffee"],
          random: () => val,
        });
        expect(res.ok).toBe(true);
        if (res.ok) {
          expect(res.templateId).toBeTruthy();
          expect(res.draft.length).toBeGreaterThan(0);
        }
      }
    });

    it("rejects businessName exceeding 120 characters or containing control characters", () => {
      const tooLong = generateReviewDraft({
        category: "cafe",
        language: "en",
        tone: "warm",
        length: "short",
        businessName: "B".repeat(121),
        aspects: ["coffee"],
      });
      expect(tooLong.ok).toBe(false);
      if (!tooLong.ok) expect(tooLong.code).toBe("INVALID_INPUT");

      const withCtrl = generateReviewDraft({
        category: "cafe",
        language: "en",
        tone: "warm",
        length: "short",
        businessName: "Roast\nLab",
        aspects: ["coffee"],
      });
      expect(withCtrl.ok).toBe(false);
      if (!withCtrl.ok) expect(withCtrl.code).toBe("INVALID_INPUT");
    });

    it("preserves literal {{customer_note}} and $ replacement patterns inside businessName without secondary expansion", () => {
      const bizName = "Cafe $& $$ $1 {{customer_note}}";
      const note = "Tried the iced latte.";
      const res = generateReviewDraft({
        category: "cafe",
        language: "en",
        tone: "warm",
        length: "short",
        businessName: bizName,
        aspects: ["coffee"],
        customerNote: note,
        random: () => 0,
      });
      expect(res.ok).toBe(true);
      if (!res.ok) return;

      expect(res.draft).toContain(bizName);
      expect(res.draft).toContain(note);
      // Verify {{customer_note}} inside businessName was NOT expanded into `note` twice
      const noteOccurrences = res.draft.split(note).length - 1;
      expect(noteOccurrences).toBe(1);
    });

    it("prefers exact-mode templates when both aspects and customerNote are supplied and selects deterministically", () => {
      const input = {
        category: "cafe" as const,
        language: "en" as const,
        tone: "warm" as const,
        length: "short" as const,
        businessName: "Bean Lab",
        aspects: ["coffee"] as const,
        customerNote: "Quick service at the counter.",
        random: () => 0,
      };

      const first = generateReviewDraft(input);
      const second = generateReviewDraft(input);
      expect(first.ok).toBe(true);
      expect(second.ok).toBe(true);
      if (!first.ok || !second.ok) return;

      expect(first.templateId).toBe(second.templateId);
      expect(first.templateId).toBe("cafe-en-warm-medium-note-1");
      expect(first.usedAspects).toEqual(["coffee"]);
      expect(first.draft).toContain("the coffee");
      expect(first.draft).toContain("Quick service at the counter.");
    });

    it("detects requiresAspects and requiresNote mismatches with template placeholders", () => {
      const aspectMismatch: ReviewTemplate = {
        id: "mismatch-aspects-1",
        version: 1,
        category: "cafe",
        language: "en",
        tone: "warm",
        length: "short",
        requiresAspects: false,
        requiresNote: true,
        pattern: "Visited {{business_name}} and liked {{aspects_phrase}}. {{customer_note}}",
      };
      const aspectIssues = validateTemplate(aspectMismatch);
      expect(
        aspectIssues.some((i) => i.message.includes("requiresAspects flag must match"))
      ).toBe(true);

      const noteMismatch: ReviewTemplate = {
        id: "mismatch-note-1",
        version: 1,
        category: "cafe",
        language: "en",
        tone: "warm",
        length: "short",
        requiresAspects: true,
        requiresNote: false,
        pattern: "Visited {{business_name}} and liked {{aspects_phrase}}. {{customer_note}}",
      };
      const noteIssues = validateTemplate(noteMismatch);
      expect(
        noteIssues.some((i) => i.message.includes("requiresNote flag must match"))
      ).toBe(true);
    });

    it("verifies the six remediated templates contain no unsupported implications", () => {
      const remediatedIds = new Set([
        "hotel-en-detailed-long-1",
        "hotel-hinglish-warm-medium-1",
        "hotel-hinglish-detailed-long-1",
        "cafe-en-warm-medium-1",
        "cafe-hinglish-warm-medium-1",
        "other-hinglish-warm-medium-1",
      ]);

      const found = STARTER_TEMPLATES.filter((t) => remediatedIds.has(t.id));
      expect(found.length).toBe(6);

      const banned = [
        /comfortable stop/i,
        /aaramdayak/i,
        /smoothly manage/i,
        /spot to unwind/i,
        /chill karne/i,
        /kaam smoothly/i,
      ];

      for (const tpl of found) {
        for (const rx of banned) {
          expect(tpl.pattern).not.toMatch(rx);
        }
        expect(validateTemplate(tpl)).toEqual([]);
      }
    });
  });

  describe("6. Phase 2.5: Expanded Library Quality, Optional Tone/Length & Seeded Shuffle", () => {
    it("contains zero exact duplicate patterns within any category and language", () => {
      const seen = new Set<string>();
      for (const t of STARTER_TEMPLATES) {
        const key = `${t.category}|${t.language}|${t.pattern.trim().toLowerCase()}`;
        expect(seen.has(key)).toBe(false);
        seen.add(key);
      }
      expect(seen.size).toBe(5000);
    });

    it("supports omitted tone and length to select across the full expanded pool", () => {
      for (const category of Object.keys(CATEGORY_ASPECTS) as Array<keyof typeof CATEGORY_ASPECTS>) {
        for (const language of ["en", "hinglish"] as const) {
          const aspectKey = CATEGORY_ASPECTS[category][0].key;
          const r1 = generateReviewDraft({
            category,
            language,
            businessName: "Test Place",
            aspects: [aspectKey],
            selectionSeed: 12345,
          });
          expect(r1.ok).toBe(true);
          if (r1.ok) {
            expect(r1.draft.length).toBeGreaterThan(15);
            expect(r1.draft).not.toContain("{{");
          }

          const r2 = generateReviewDraft({
            category,
            language,
            businessName: "Test Place",
            customerNote: "Quick visit today",
            selectionSeed: 12345,
          });
          expect(r2.ok).toBe(true);
          if (r2.ok) {
            expect(r2.draft).toContain("Quick visit today");
          }

          const r3 = generateReviewDraft({
            category,
            language,
            businessName: "Test Place",
            aspects: [aspectKey],
            customerNote: "Quick visit today",
            selectionSeed: 12345,
          });
          expect(r3.ok).toBe(true);
          if (r3.ok) {
            expect(r3.draft).toContain("Quick visit today");
          }
        }
      }
    });

    it("seeded Fisher-Yates selection is reproducible for the same seed, distinct across seeds, and walks without repetition", () => {
      const a1 = generateReviewDraft({
        category: "cafe",
        language: "en",
        businessName: "Roast Lab",
        aspects: ["coffee"],
        selectionSeed: 111111,
      });
      const a2 = generateReviewDraft({
        category: "cafe",
        language: "en",
        businessName: "Roast Lab",
        aspects: ["coffee"],
        selectionSeed: 111111,
      });
      expect(a1.ok && a2.ok).toBe(true);
      if (a1.ok && a2.ok) {
        expect(a1.templateId).toBe(a2.templateId);
      }

      // Different seeds produce varied starting templates across representative seeds
      const starts = new Set<string>();
      for (let s = 1; s <= 15; s++) {
        const res = generateReviewDraft({
          category: "cafe",
          language: "en",
          businessName: "Roast Lab",
          aspects: ["coffee"],
          selectionSeed: s * 9876543,
        });
        expect(res.ok).toBe(true);
        if (res.ok) starts.add(res.templateId);
      }
      expect(starts.size).toBeGreaterThan(5);

      // Walking exclusions with the same seed never repeats until exhausted
      const seenIds = new Set<string>();
      for (let step = 0; step < 25; step++) {
        const res = generateReviewDraft({
          category: "cafe",
          language: "en",
          businessName: "Roast Lab",
          aspects: ["coffee"],
          excludeIds: Array.from(seenIds),
          selectionSeed: 424242,
        });
        expect(res.ok).toBe(true);
        if (res.ok) {
          expect(seenIds.has(res.templateId)).toBe(false);
          seenIds.add(res.templateId);
        }
      }
      expect(seenIds.size).toBe(25);
    });
  });

  describe("7. Phase 2.9: Full-Library Grammar, Naturalness & Aspect Compatibility Quality Audit", () => {
    it("renders natural value-for-money wording across every eligible template and category without awkward constructions", () => {
      const badValuePatterns = [
        /experience of (?:the )?value for money/i,
        /impression of (?:the )?value for money/i,
        /noticed (?:the )?value for money right away/i,
        /enjoyed (?:the )?value for money/i,
        /value money experience/i,
        /value for money dekh kar/i,
        /value for money ka experience kaafi smooth/i,
        /yahan ka value for money/i,
        /value for money (?:went smoothly|turned out|handled (?:well|properly))/i,
      ];

      for (const category of Object.keys(CATEGORY_ASPECTS) as Array<keyof typeof CATEGORY_ASPECTS>) {
        for (const language of ["en", "hinglish"] as const) {
          const matching = STARTER_TEMPLATES.filter(
            (t) => t.category === category && t.language === language && t.requiresAspects,
          );
          expect(matching.length).toBeGreaterThan(300);

          for (const tpl of matching) {
            const res = generateReviewDraft(
              {
                category,
                language,
                tone: tpl.tone,
                length: "short",
                businessName: "Sunrise Spot",
                aspects: ["value"],
                customerNote: tpl.requiresNote ? "Nice experience overall." : undefined,
                excludeIds: matching.filter((m) => m.id !== tpl.id).map((m) => m.id),
              },
              STARTER_TEMPLATES,
            );
            expect(res.ok).toBe(true);
            if (res.ok) {
              for (const badRx of badValuePatterns) {
                expect(res.draft).not.toMatch(badRx);
              }
              expect(res.draft).not.toMatch(/[.!?]\s+[a-z]/);
            }
          }
        }
      }
    });

    it("maintains English singular/plural agreement, sentence-start capitalization, and clean note punctuation", () => {
      const pluralCases: Array<[keyof typeof CATEGORY_ASPECTS, string[]]> = [
        ["cafe", ["beverages"]],
        ["cafe", ["coffee", "ambience"]],
        ["hotel", ["amenities"]],
        ["hotel", ["cleanliness"]],
        ["restaurant", ["portion_size"]],
        ["salon", ["haircut", "styling"]],
      ];

      for (const [category, aspects] of pluralCases) {
        const matching = STARTER_TEMPLATES.filter(
          (t) => t.category === category && t.language === "en" && t.requiresAspects,
        );
        for (const tpl of matching) {
          const res = generateReviewDraft(
            {
              category,
              language: "en",
              tone: tpl.tone,
              length: "short",
              businessName: "City Venue",
              aspects,
              customerNote: tpl.requiresNote ? "Appreciated the quick turnaround." : undefined,
              excludeIds: matching.filter((m) => m.id !== tpl.id).map((m) => m.id),
            },
            STARTER_TEMPLATES,
          );
          expect(res.ok).toBe(true);
          if (res.ok) {
            expect(res.draft).not.toMatch(/\b(?:beverages|amenities|portion sizes) was\b/i);
            expect(res.draft).not.toMatch(/\band (?:the )?[a-z ]+ was\b/i);
            expect(res.draft).not.toMatch(/\.\./);
            expect(res.draft).not.toMatch(/[.!?]\s+[a-z]/);
            expect(res.draft).not.toMatch(/\b[Aa]\s+(?:appointment|experience|interaction|outing|hotel|salon)\b/);
          }
        }
      }
    });

    it("maintains Hinglish spelling consistency, oblique postpositions, and category relevance", () => {
      for (const category of Object.keys(CATEGORY_ASPECTS) as Array<keyof typeof CATEGORY_ASPECTS>) {
        const aspectKeys = CATEGORY_ASPECTS[category].some((a) => a.key === "staff_interaction")
          ? ["staff_interaction"]
          : [CATEGORY_ASPECTS[category][0].key];

        const matching = STARTER_TEMPLATES.filter(
          (t) => t.category === category && t.language === "hinglish" && t.requiresAspects,
        );
        for (const tpl of matching) {
          const res = generateReviewDraft(
            {
              category,
              language: "hinglish",
              tone: tpl.tone,
              length: "short",
              businessName: "Desi Corner",
              aspects: aspectKeys,
              customerNote: tpl.requiresNote ? "Sab kuch time par hua." : undefined,
              excludeIds: matching.filter((m) => m.id !== tpl.id).map((m) => m.id),
            },
            STARTER_TEMPLATES,
          );
          expect(res.ok).toBe(true);
          if (res.ok) {
            expect(res.draft).not.toMatch(/\bstaff ka behaviour (?:par|se|ne|ko|ka|ki|ke)\b/i);
            expect(res.draft).not.toMatch(/[.!?]\s+[a-z]/);
            expect(res.draft).not.toMatch(/\.\./);

            if (category !== "hotel") {
              expect(res.draft.toLowerCase()).not.toMatch(/\b(?:room comfort|stopover|check-in)\b/);
            }
            if (category !== "salon") {
              expect(res.draft.toLowerCase()).not.toMatch(/\b(?:haircut|styling|grooming)\b/);
            }
          }
        }
      }
    });

    it("detects ungrammatical template patterns via validateTemplate static audit", () => {
      const badGrammarTpl: ReviewTemplate = {
        id: "bad-grammar-1",
        version: 1,
        category: "cafe",
        language: "en",
        tone: "warm",
        length: "short",
        requiresAspects: true,
        requiresNote: false,
        pattern: "Had a appointment at {{business_name}}. I had a good impression of {{aspects_phrase}}.",
      };
      const issues = validateTemplate(badGrammarTpl);
      expect(issues.length).toBeGreaterThanOrEqual(2);
      expect(issues.some((i) => i.message.includes("awkward or ungrammatical"))).toBe(true);
    });

    it("provides 600 distinct Long review patterns covering all categories, languages, and input modes with 45-100 word output", () => {
      const longSeen = new Set<string>();
      for (const category of Object.keys(CATEGORY_ASPECTS) as Array<keyof typeof CATEGORY_ASPECTS>) {
        for (const language of ["en", "hinglish"] as const) {
          const catLangLong = STARTER_TEMPLATES.filter(
            (t) => t.category === category && t.language === language && Boolean(t.longPattern),
          );
          expect(catLangLong.length).toBe(60);

          for (const t of catLangLong) {
            const key = `${t.category}|${t.language}|${t.longPattern!.trim().toLowerCase()}`;
            expect(longSeen.has(key)).toBe(false);
            longSeen.add(key);
          }

          const firstAspect = CATEGORY_ASPECTS[category][0].key;
          const modes: Array<{ aspects?: string[]; customerNote?: string }> = [
            { aspects: [firstAspect] },
            { aspects: ["value"] },
            { customerNote: "Everything went smoothly during our visit." },
            { aspects: [firstAspect, "value"], customerNote: "Very convenient experience overall." },
          ];

          for (const mode of modes) {
            const longRes = generateReviewDraft({
              category,
              language,
              length: "long",
              businessName: "Sunrise Spot",
              aspects: mode.aspects,
              customerNote: mode.customerNote,
              selectionSeed: 77777,
            });
            expect(longRes.ok).toBe(true);
            if (longRes.ok) {
              expect(longRes.length).toBe("long");
              const words = longRes.draft.trim().split(/\s+/).length;
              expect(words).toBeGreaterThanOrEqual(45);
              expect(words).toBeLessThanOrEqual(105);
              const sentences = longRes.draft.split(/[.!?]+/).filter((s) => s.trim().length > 0);
              expect(sentences.length).toBeGreaterThanOrEqual(3);
            }

            const shortRes = generateReviewDraft({
              category,
              language,
              length: "short",
              businessName: "Sunrise Spot",
              aspects: mode.aspects,
              customerNote: mode.customerNote,
              selectionSeed: 77777,
            });
            expect(shortRes.ok).toBe(true);
            if (shortRes.ok) {
              expect(shortRes.length).toBe("short");
              const shortWords = shortRes.draft.trim().split(/\s+/).length;
              expect(shortWords).toBeLessThanOrEqual(42);
            }
          }
        }
      }
      expect(longSeen.size).toBe(600);
    });

    it("Phase 2.10.2: eliminates Long/Short repetition, enforces Hinglish aspect agreement, and rejects invalid direct engine lengths", () => {
      // 1. No longPattern repeats "experience" >= 2 times, and no two longPatterns share a 3-sentence stem
      const stemSet = new Set<string>();
      for (const t of STARTER_TEMPLATES) {
        const shortExp = (t.pattern.match(/\bexperience\b/gi) || []).length;
        expect(shortExp).toBeLessThanOrEqual(1);
        expect((t.pattern.match(/kaafi accha raha/gi) || []).length).toBeLessThanOrEqual(1);
        expect((t.pattern.match(/kaafi accha laga/gi) || []).length).toBeLessThanOrEqual(1);

        if (t.longPattern) {
          const longExp = (t.longPattern.match(/\bexperience\b/gi) || []).length;
          expect(longExp).toBeLessThanOrEqual(1);
          const sents = t.longPattern.split(/(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean);
          if (sents.length >= 3) {
            const stem = sents.slice(0, -1).join(" ");
            expect(stemSet.has(stem)).toBe(false);
            stemSet.add(stem);
          }
        }
      }
      expect(stemSet.size).toBe(600);

      // 2. Paired Hinglish aspects never render singular masculine "kaafi accha raha" / "kaafi sahi laga"
      for (const [cat, aspects] of [
        ["cafe", ["coffee", "beverages"]],
        ["hotel", ["cleanliness", "room_comfort"]],
        ["other", ["product_quality", "service"]],
      ] as const) {
        for (const length of ["short", "long"] as const) {
          for (let i = 0; i < 15; i++) {
            const res = generateReviewDraft({
              category: cat,
              language: "hinglish",
              length,
              businessName: "Test Spot",
              aspects: [...aspects],
              selectionSeed: 1000 + i,
            });
            expect(res.ok).toBe(true);
            if (res.ok) {
              expect(res.draft).not.toMatch(/aur (?:beverages|room comfort|service) (?:bhi )?kaafi accha raha/);
              expect(res.draft).not.toMatch(/aur (?:beverages|room comfort|service) kaafi (?:accha|sahi) laga/);
            }
          }
        }
      }

      // 3. Single feminine Hinglish aspect uses feminine agreement where applicable
      for (let i = 0; i < 15; i++) {
        const res = generateReviewDraft({
          category: "cafe",
          language: "hinglish",
          length: "short",
          businessName: "Test Cafe",
          aspects: ["coffee"],
          selectionSeed: 2000 + i,
        });
        expect(res.ok).toBe(true);
        if (res.ok) {
          expect(res.draft).not.toMatch(/\bcoffee (?:bhi )?kaafi accha raha\b/);
          expect(res.draft).not.toMatch(/\bcoffee kaafi (?:accha|sahi) laga\b/);
        }
      }

      // 4. Direct engine length validation: omitted defaults to "short"; invalid values including "medium" fail
      const defaultRes = generateReviewDraft({
        category: "cafe",
        language: "en",
        businessName: "Test Cafe",
        aspects: ["coffee"],
      });
      expect(defaultRes.ok).toBe(true);
      if (defaultRes.ok) expect(defaultRes.length).toBe("short");

      for (const badLen of ["medium", "novel", "", "extra_long"] as any[]) {
        const badRes = generateReviewDraft({
          category: "cafe",
          language: "en",
          length: badLen,
          businessName: "Test Cafe",
          aspects: ["coffee"],
        });
        expect(badRes.ok).toBe(false);
        if (!badRes.ok) expect(badRes.code).toBe("INVALID_INPUT");
      }
    });
  });
});
