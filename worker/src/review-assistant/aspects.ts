import type { BusinessCategory } from "../types";
import type { AspectDefinition, ReviewLanguage } from "./types";

export const CATEGORY_ASPECTS: Record<
  BusinessCategory,
  readonly AspectDefinition[]
> = {
  hotel: [
    { key: "cleanliness", enPhrase: "the cleanliness", hinglishPhrase: "saf-safai" },
    { key: "room_comfort", enPhrase: "the room comfort", hinglishPhrase: "room comfort" },
    { key: "location", enPhrase: "the location", hinglishPhrase: "location" },
    { key: "check_in", enPhrase: "the check-in process", hinglishPhrase: "check-in process" },
    { key: "amenities", enPhrase: "the amenities", hinglishPhrase: "amenities" },
    { key: "staff_interaction", enPhrase: "the staff interaction", hinglishPhrase: "staff ka behaviour" },
    { key: "food", enPhrase: "the food", hinglishPhrase: "khana" },
    { key: "value", enPhrase: "the value for money", hinglishPhrase: "value for money" },
  ],
  restaurant: [
    { key: "food", enPhrase: "the food", hinglishPhrase: "khana" },
    { key: "taste", enPhrase: "the taste", hinglishPhrase: "taste" },
    { key: "freshness", enPhrase: "the freshness", hinglishPhrase: "freshness" },
    { key: "portion_size", enPhrase: "the portion sizes", hinglishPhrase: "portion size" },
    { key: "ambience", enPhrase: "the ambience", hinglishPhrase: "ambience" },
    { key: "cleanliness", enPhrase: "the cleanliness", hinglishPhrase: "saf-safai" },
    { key: "service", enPhrase: "the service", hinglishPhrase: "service" },
    { key: "value", enPhrase: "the value for money", hinglishPhrase: "value for money" },
  ],
  cafe: [
    { key: "coffee", enPhrase: "the coffee", hinglishPhrase: "coffee" },
    { key: "beverages", enPhrase: "the beverages", hinglishPhrase: "beverages" },
    { key: "food", enPhrase: "the food", hinglishPhrase: "khana aur snacks" },
    { key: "ambience", enPhrase: "the ambience", hinglishPhrase: "ambience" },
    { key: "seating", enPhrase: "the seating", hinglishPhrase: "seating" },
    { key: "cleanliness", enPhrase: "the cleanliness", hinglishPhrase: "saf-safai" },
    { key: "service", enPhrase: "the service", hinglishPhrase: "service" },
    { key: "value", enPhrase: "the value for money", hinglishPhrase: "value for money" },
  ],
  salon: [
    { key: "haircut", enPhrase: "the haircut", hinglishPhrase: "haircut" },
    { key: "styling", enPhrase: "the styling", hinglishPhrase: "styling" },
    { key: "grooming", enPhrase: "the grooming service", hinglishPhrase: "grooming service" },
    { key: "cleanliness", enPhrase: "the cleanliness", hinglishPhrase: "saf-safai" },
    { key: "staff_interaction", enPhrase: "the staff interaction", hinglishPhrase: "staff ka behaviour" },
    { key: "consultation", enPhrase: "the consultation", hinglishPhrase: "consultation" },
    { key: "appointment_experience", enPhrase: "the appointment experience", hinglishPhrase: "appointment experience" },
    { key: "value", enPhrase: "the value for money", hinglishPhrase: "value for money" },
  ],
  other: [
    { key: "product_quality", enPhrase: "the product quality", hinglishPhrase: "product quality" },
    { key: "service", enPhrase: "the service", hinglishPhrase: "service" },
    { key: "staff_interaction", enPhrase: "the staff interaction", hinglishPhrase: "staff ka behaviour" },
    { key: "cleanliness", enPhrase: "the cleanliness", hinglishPhrase: "saf-safai" },
    { key: "communication", enPhrase: "the communication", hinglishPhrase: "communication" },
    { key: "delivery", enPhrase: "the delivery", hinglishPhrase: "delivery" },
    { key: "value", enPhrase: "the value for money", hinglishPhrase: "value for money" },
    { key: "overall_experience", enPhrase: "the overall experience", hinglishPhrase: "overall experience" },
  ],
};

const ASPECT_MAP: Record<BusinessCategory, Map<string, AspectDefinition>> = {
  hotel: new Map(CATEGORY_ASPECTS.hotel.map((a) => [a.key, a])),
  restaurant: new Map(CATEGORY_ASPECTS.restaurant.map((a) => [a.key, a])),
  cafe: new Map(CATEGORY_ASPECTS.cafe.map((a) => [a.key, a])),
  salon: new Map(CATEGORY_ASPECTS.salon.map((a) => [a.key, a])),
  other: new Map(CATEGORY_ASPECTS.other.map((a) => [a.key, a])),
};

export function isValidAspectForCategory(
  category: BusinessCategory,
  aspectKey: string,
): boolean {
  const map = ASPECT_MAP[category];
  return Boolean(map && map.has(aspectKey));
}

const PLURAL_ASPECT_KEYS = new Set<string>([
  "amenities",
  "beverages",
  "portion_size",
]);

export function isPluralAspectsSelection(aspectKeys: readonly string[]): boolean {
  if (aspectKeys.length > 1) return true;
  if (aspectKeys.length === 1) {
    return PLURAL_ASPECT_KEYS.has(aspectKeys[0]);
  }
  return false;
}

export function formatConfirmedAspectsPhrase(
  category: BusinessCategory,
  aspectKeys: readonly string[],
  language: ReviewLanguage,
): string {
  const map = ASPECT_MAP[category];
  const phrases = aspectKeys
    .map((key) => map.get(key))
    .filter((def): def is AspectDefinition => Boolean(def))
    .map((def) => {
      if (language === "hinglish") return def.hinglishPhrase;
      return def.key === "value" ? "value for money" : def.enPhrase;
    });

  if (phrases.length === 0) return "";
  if (phrases.length === 1) return phrases[0];

  const conj = language === "hinglish" ? "aur" : "and";
  if (phrases.length === 2) {
    return `${phrases[0]} ${conj} ${phrases[1]}`;
  }

  const head = phrases.slice(0, -1).join(", ");
  const tail = phrases[phrases.length - 1];
  return language === "hinglish" ? `${head} ${conj} ${tail}` : `${head}, ${conj} ${tail}`;
}
