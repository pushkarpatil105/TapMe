export type AppEnv = Omit<
  Env,
  "ADMIN_ORIGINS" | "COOKIE_SAME_SITE" | "COOKIE_NAME"
> & {
  PASSWORD_PEPPER: string;
  ADMIN_ORIGINS: string;
  COOKIE_SAME_SITE: "Lax" | "Strict" | "None";
  COOKIE_NAME: string;
};

export type LinkPlatform =
  | "google_reviews"
  | "instagram"
  | "whatsapp"
  | "github"
  | "linkedin"
  | "facebook"
  | "youtube"
  | "email"
  | "website"
  | "other";

export type BusinessCategory =
  | "hotel"
  | "restaurant"
  | "cafe"
  | "salon"
  | "other";

export type QrType =
  | "google_review"
  | "instagram"
  | "whatsapp"
  | "all_in_one";

export interface CardLink {
  id: string;
  card_number: number;
  platform: LinkPlatform;
  label: string;
  destination_url: string;
  display_order: number;
  is_enabled: boolean;
  created_at: string;
}

export interface Card {
  card_number: number;
  formatted_card_number: string;
  public_token: string;
  business_name: string;
  location: string | null;
  status: "active" | "inactive" | "archived";
  qr_type: QrType;
  configured_at: string | null;
  is_configured: boolean;
  created_at: string;
  updated_at: string;
  created_by: string;
  updated_by: string | null;
  total_scans: number;
  business_category: BusinessCategory | null;
  ai_review_enabled: boolean;
  links?: CardLink[];
}

export interface CreateLinkInput {
  platform: LinkPlatform;
  destination_url: string;
  label?: string;
  is_enabled?: boolean;
  display_order?: number;
}

export interface CreateCardInput {
  business_name: string;
  location?: string | null;
  qr_type: QrType;
  links?: CreateLinkInput[];
  business_category?: BusinessCategory | null | "";
  ai_review_enabled?: boolean;
}

export interface UpdateCardInput {
  business_name?: string;
  location?: string | null;
  links?: CreateLinkInput[];
  business_category?: BusinessCategory | null | "";
  ai_review_enabled?: boolean;
}