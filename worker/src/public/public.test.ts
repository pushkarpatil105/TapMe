import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { env } from "cloudflare:workers";
import type { AppEnv } from "../types";
import { createCard } from "../cards/cards";
import { createSession, createSessionCookie } from "../auth/session";
import {
  recordScanEvent,
  isValidPublicToken,
  shouldIgnoreScan,
  renderSingleEmailHtmlPage,
  isValidDestinationUrl,
  sanitizeHref,
} from "./public";
import worker from "../index";

const testEnv = env as AppEnv;

let mainAdminId: string;
let mainAdminCookie: string;

beforeEach(async () => {
  mainAdminId = crypto.randomUUID();

  // Create main_admin for creating test cards
  await testEnv.DB.prepare(
    `INSERT INTO admins (id, username, password_hash, role)
     VALUES (?, ?, ?, ?)`
  )
    .bind(mainAdminId, `admin_${mainAdminId.slice(0, 8)}`, "hash", "main_admin")
    .run();

  const session = await createSession(testEnv, mainAdminId);
  mainAdminCookie = createSessionCookie(testEnv, session.token);
});

afterEach(async () => {
  await testEnv.DB.prepare("DELETE FROM scan_events").run();
  await testEnv.DB.prepare("DELETE FROM audit_logs").run();
  await testEnv.DB.prepare("DELETE FROM card_links").run();
  await testEnv.DB.prepare("DELETE FROM cards").run();
  await testEnv.DB.prepare("DELETE FROM sessions").run();
  await testEnv.DB.prepare("DELETE FROM admins WHERE id = ?").bind(mainAdminId).run();
});

describe("Public Redirect System — Validation & Unit", () => {
  it("validates public token format correctly", () => {
    // Valid 24-character base64url tokens
    expect(isValidPublicToken("abcDEF123_-xyz7890123456")).toBe(true);
    expect(isValidPublicToken("A1b2C3d4E5f6G7h8I9j0K1l2")).toBe(true);

    // Invalid tokens
    expect(isValidPublicToken("")).toBe(false);
    expect(isValidPublicToken("short")).toBe(false);
    expect(isValidPublicToken("invalid/token/with/slashes")).toBe(false);
    expect(isValidPublicToken("token with spaces")).toBe(false);
    expect(isValidPublicToken("token$with@special!chars")).toBe(false);
    expect(isValidPublicToken(null)).toBe(false);
    expect(isValidPublicToken(undefined)).toBe(false);
  });

  it("identifies prefetch requests and crawlers correctly", () => {
    // Prefetch headers
    expect(
      shouldIgnoreScan(
        new Request("http://localhost:8787/r/test", {
          headers: { Purpose: "prefetch" },
        })
      )
    ).toBe(true);

    expect(
      shouldIgnoreScan(
        new Request("http://localhost:8787/r/test", {
          headers: { "Sec-Purpose": "prefetch" },
        })
      )
    ).toBe(true);

    expect(
      shouldIgnoreScan(
        new Request("http://localhost:8787/r/test", {
          headers: { "Sec-Purpose": "prerender" },
        })
      )
    ).toBe(true);

    // Bot User-Agents
    expect(
      shouldIgnoreScan(
        new Request("http://localhost:8787/r/test", {
          headers: {
            "User-Agent":
              "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
          },
        })
      )
    ).toBe(true);

    expect(
      shouldIgnoreScan(
        new Request("http://localhost:8787/r/test", {
          headers: {
            "User-Agent": "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)",
          },
        })
      )
    ).toBe(true);

    expect(
      shouldIgnoreScan(
        new Request("http://localhost:8787/r/test", {
          headers: { "User-Agent": "WhatsApp/2.21.12.21 A" },
        })
      )
    ).toBe(true);

    expect(
      shouldIgnoreScan(
        new Request("http://localhost:8787/r/test", {
          headers: { "User-Agent": "Twitterbot/1.0" },
        })
      )
    ).toBe(true);

    // Legitimate user browser requests
    expect(
      shouldIgnoreScan(
        new Request("http://localhost:8787/r/test", {
          headers: {
            "User-Agent":
              "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
          },
        })
      )
    ).toBe(false);

    expect(
      shouldIgnoreScan(
        new Request("http://localhost:8787/r/test", {
          headers: {
            "User-Agent":
              "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.6099.144 Mobile Safari/537.36",
          },
        })
      )
    ).toBe(false);
  });
});

describe("Public Redirect System — Endpoints & Integration", () => {
  it("1. Valid active token with zero enabled links returns unavailable page", async () => {
    const created = await createCard(
      testEnv,
      mainAdminId,
      {
        business_name: "No Links Cafe",
        qr_type: "all_in_one",
        links: [],
      },
      { business_name: "No Links Cafe", qr_type: "all_in_one" }
    );
    expect(created.success).toBe(true);
    if (!created.success) return;

    const token = created.card.public_token;

    // HTML request (default browser navigation)
    const resHtml = await worker.fetch(new Request(`http://localhost:8787/r/${token}`), testEnv, {
      waitUntil: () => {},
      passThroughOnException: () => {},
    } as any);

    expect(resHtml.status).toBe(404);
    const htmlText = await resHtml.text();
    expect(htmlText).toContain("Destinations are not currently available");

    // JSON request
    const resJson = await worker.fetch(new Request(`http://localhost:8787/r/${token}`, {
      headers: { Accept: "application/json" },
    }), testEnv, {
      waitUntil: () => {},
      passThroughOnException: () => {},
    } as any);

    expect(resJson.status).toBe(404);
    const json = (await resJson.json()) as any;
    expect(json.success).toBe(false);
    expect(json.error).toContain("Destinations are not currently available");
  });

  it("2. Valid active token with one enabled link redirects directly with HTTP 302", async () => {
    const destinationUrl = "https://g.page/r/tapme-test-review";
    const created = await createCard(
      testEnv,
      mainAdminId,
      {
        business_name: "Single Link Pizza",
        qr_type: "google_review",
        links: [
          {
            platform: "google_reviews",
            destination_url: destinationUrl,
            is_enabled: true,
          },
        ],
      },
      { business_name: "Single Link Pizza", qr_type: "google_review" }
    );
    expect(created.success).toBe(true);
    if (!created.success) return;

    const token = created.card.public_token;

    const request = new Request(`http://localhost:8787/r/${token}`, {
      redirect: "manual",
    });

    const response = await worker.fetch(request, testEnv, {
      waitUntil: () => {},
      passThroughOnException: () => {},
    } as any);

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(destinationUrl);
    expect(response.headers.get("Cache-Control")).toContain("no-store");
  });

  it("3. Valid active token with multiple enabled links returns selection interface", async () => {
    const created = await createCard(
      testEnv,
      mainAdminId,
      {
        business_name: "Multi Link Bistro",
        qr_type: "all_in_one",
        links: [
          {
            platform: "google_reviews",
            destination_url: "https://g.page/r/bistro-review",
            label: "Review Us on Google",
            display_order: 0,
            is_enabled: true,
          },
          {
            platform: "instagram",
            destination_url: "https://instagram.com/bistro",
            label: "Follow our Instagram",
            display_order: 1,
            is_enabled: true,
          },
        ],
      },
      { business_name: "Multi Link Bistro", qr_type: "all_in_one" }
    );
    expect(created.success).toBe(true);
    if (!created.success) return;

    const token = created.card.public_token;

    // A. Browser navigation (HTML)
    const resHtml = await worker.fetch(new Request(`http://localhost:8787/r/${token}`), testEnv, {
      waitUntil: () => {},
      passThroughOnException: () => {},
    } as any);

    expect(resHtml.status).toBe(200);
    const htmlText = await resHtml.text();
    expect(htmlText).toContain("Multi Link Bistro");
    expect(htmlText).toContain("https://g.page/r/bistro-review");
    expect(htmlText).toContain("https://instagram.com/bistro");
    expect(htmlText).toContain("Review Us on Google");
    expect(htmlText).toContain("Follow our Instagram");
    // Destination links must open in the current tab (no target="_blank" and no window.open)
    expect(htmlText).not.toContain('target="_blank"');
    expect(htmlText).not.toContain("target=");
    expect(htmlText).not.toContain("window.open");
    expect(htmlText).toContain('<a href="https://g.page/r/bistro-review" class="link-card">');
    expect(htmlText).toContain('<a href="https://instagram.com/bistro" class="link-card">');

    // B. JSON client request (GET /r/:token with Accept: application/json)
    const resJson = await worker.fetch(new Request(`http://localhost:8787/r/${token}`, {
      headers: { Accept: "application/json" },
    }), testEnv, {
      waitUntil: () => {},
      passThroughOnException: () => {},
    } as any);

    expect(resJson.status).toBe(200);
    const json = (await resJson.json()) as any;
    expect(json.success).toBe(true);
    expect(json.data.status).toBe("multiple");
    expect(json.data.business_name).toBe("Multi Link Bistro");
    expect(json.data.links).toHaveLength(2);
    expect(json.data.links[0].platform).toBe("google_reviews");
    expect(json.data.links[1].platform).toBe("instagram");

    // C. Public customer API (GET /api/public/cards/:token)
    const resApi = await worker.fetch(new Request(`http://localhost:8787/api/public/cards/${token}`), testEnv, {
      waitUntil: () => {},
      passThroughOnException: () => {},
    } as any);

    expect(resApi.status).toBe(200);
    const apiJson = (await resApi.json()) as any;
    expect(apiJson.success).toBe(true);
    expect(apiJson.data.business_name).toBe("Multi Link Bistro");
    expect(apiJson.data.status).toBe("active");
    expect(apiJson.data.links).toHaveLength(2);
    // Never expose internal IDs
    expect(apiJson.data.card_number).toBeUndefined();
    expect(apiJson.data.created_by).toBeUndefined();
  });

  it("4. Unknown token returns 404 unavailable/not-found response", async () => {
    const unknownToken = "NonExistentToken12345678";

    // /r/:token
    const res = await worker.fetch(new Request(`http://localhost:8787/r/${unknownToken}`), testEnv, {
      waitUntil: () => {},
      passThroughOnException: () => {},
    } as any);
    expect(res.status).toBe(404);
    const htmlText = await res.text();
    expect(htmlText).toContain("Card not found");

    // /api/public/cards/:token
    const resApi = await worker.fetch(new Request(`http://localhost:8787/api/public/cards/${unknownToken}`), testEnv, {
      waitUntil: () => {},
      passThroughOnException: () => {},
    } as any);
    expect(resApi.status).toBe(404);
    const json = (await resApi.json()) as any;
    expect(json.success).toBe(false);
    expect(json.error).toBe("Card not found.");
  });

  it("5. Invalid token format returns 400 Bad Request before database query", async () => {
    // Malformed tokens
    const invalidTokens = ["bad!token", "short", "token with spaces", "nested/token"];

    for (const badToken of invalidTokens) {
      const res = await worker.fetch(new Request(`http://localhost:8787/r/${badToken}`), testEnv, {
        waitUntil: () => {},
        passThroughOnException: () => {},
      } as any);
      expect(res.status).toBe(400);

      const resApi = await worker.fetch(new Request(`http://localhost:8787/api/public/cards/${badToken}`), testEnv, {
        waitUntil: () => {},
        passThroughOnException: () => {},
      } as any);
      expect(resApi.status).toBe(400);
    }
  });

  it("6. Inactive card returns unavailable page and does not redirect", async () => {
    const created = await createCard(
      testEnv,
      mainAdminId,
      {
        business_name: "Inactive Coffee",
        qr_type: "whatsapp",
        links: [{ platform: "whatsapp", destination_url: "https://wa.me/12345", is_enabled: true }],
      },
      { business_name: "Inactive Coffee", qr_type: "whatsapp" }
    );
    expect(created.success).toBe(true);
    if (!created.success) return;

    // Deactivate the card
    await worker.fetch(new Request(`http://localhost:8787/api/cards/${created.card.card_number}/deactivate`, {
      method: "POST",
      headers: { Origin: "http://localhost:5173", Cookie: mainAdminCookie },
    }), testEnv, { waitUntil: () => {}, passThroughOnException: () => {} } as any);

    const token = created.card.public_token;

    // /r/:token must not redirect
    const res = await worker.fetch(new Request(`http://localhost:8787/r/${token}`, { redirect: "manual" }), testEnv, {
      waitUntil: () => {},
      passThroughOnException: () => {},
    } as any);

    expect(res.status).toBe(404);
    expect(res.headers.get("Location")).toBeNull();
    const text = await res.text();
    expect(text).toContain("This card is currently unavailable");

    // /api/public/cards/:token
    const resApi = await worker.fetch(new Request(`http://localhost:8787/api/public/cards/${token}`), testEnv, {
      waitUntil: () => {},
      passThroughOnException: () => {},
    } as any);

    expect(resApi.status).toBe(404);
    const json = (await resApi.json()) as any;
    expect(json.success).toBe(false);
    expect(json.status).toBe("unavailable");
  });

  it("7. Archived card returns unavailable page and does not redirect", async () => {
    const created = await createCard(
      testEnv,
      mainAdminId,
      {
        business_name: "Archived Bakery",
        qr_type: "google_review",
        links: [{ platform: "google_reviews", destination_url: "https://g.page/bakery", is_enabled: true }],
      },
      { business_name: "Archived Bakery", qr_type: "google_review" }
    );
    expect(created.success).toBe(true);
    if (!created.success) return;

    // Archive the card
    await worker.fetch(new Request(`http://localhost:8787/api/cards/${created.card.card_number}/archive`, {
      method: "POST",
      headers: { Origin: "http://localhost:5173", Cookie: mainAdminCookie },
    }), testEnv, { waitUntil: () => {}, passThroughOnException: () => {} } as any);

    const token = created.card.public_token;

    // /r/:token must not redirect
    const res = await worker.fetch(new Request(`http://localhost:8787/r/${token}`, { redirect: "manual" }), testEnv, {
      waitUntil: () => {},
      passThroughOnException: () => {},
    } as any);

    expect(res.status).toBe(404);
    expect(res.headers.get("Location")).toBeNull();
    const text = await res.text();
    expect(text).toContain("This card is currently unavailable");

    // /api/public/cards/:token
    const resApi = await worker.fetch(new Request(`http://localhost:8787/api/public/cards/${token}`), testEnv, {
      waitUntil: () => {},
      passThroughOnException: () => {},
    } as any);

    expect(resApi.status).toBe(404);
    const json = (await resApi.json()) as any;
    expect(json.success).toBe(false);
    expect(json.status).toBe("unavailable");
  });

  it("8. Disabled links are excluded from public results and single-link resolution", async () => {
    const created = await createCard(
      testEnv,
      mainAdminId,
      {
        business_name: "Mixed Links Store",
        qr_type: "all_in_one",
        links: [
          {
            platform: "google_reviews",
            destination_url: "https://g.page/mixed-enabled",
            is_enabled: true,
          },
          {
            platform: "instagram",
            destination_url: "https://instagram.com/mixed-disabled",
            is_enabled: false,
          },
        ],
      },
      { business_name: "Mixed Links Store", qr_type: "all_in_one" }
    );
    expect(created.success).toBe(true);
    if (!created.success) return;

    const token = created.card.public_token;

    // For all_in_one with exactly 1 enabled link (and 1 disabled link), /r/:token directly redirects (HTTP 302) to the single enabled link
    const res = await worker.fetch(new Request(`http://localhost:8787/r/${token}`, { redirect: "manual" }), testEnv, {
      waitUntil: () => {},
      passThroughOnException: () => {},
    } as any);

    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("https://g.page/mixed-enabled");

    // Customer API excludes disabled links
    const resApi = await worker.fetch(new Request(`http://localhost:8787/api/public/cards/${token}`), testEnv, {
      waitUntil: () => {},
      passThroughOnException: () => {},
    } as any);

    expect(resApi.status).toBe(200);
    const json = (await resApi.json()) as any;
    expect(json.data.links).toHaveLength(1);
    expect(json.data.links[0].destination_url).toBe("https://g.page/mixed-enabled");
  });

  it("9. Public requests succeed without cookies", async () => {
    const created = await createCard(
      testEnv,
      mainAdminId,
      {
        business_name: "No Cookie Shop",
        qr_type: "google_review",
        links: [{ platform: "google_reviews", destination_url: "https://example.com/nocookie", is_enabled: true }],
      },
      { business_name: "No Cookie Shop", qr_type: "google_review" }
    );
    expect(created.success).toBe(true);
    if (!created.success) return;

    const token = created.card.public_token;

    // Explicitly verify no Cookie header
    const req = new Request(`http://localhost:8787/r/${token}`, { redirect: "manual" });
    expect(req.headers.get("Cookie")).toBeNull();

    const res = await worker.fetch(req, testEnv, { waitUntil: () => {}, passThroughOnException: () => {} } as any);
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("https://example.com/nocookie");
  });

  it("10. Public requests succeed without Origin headers", async () => {
    const created = await createCard(
      testEnv,
      mainAdminId,
      {
        business_name: "No Origin Shop",
        qr_type: "google_review",
        links: [{ platform: "google_reviews", destination_url: "https://example.com/noorigin", is_enabled: true }],
      },
      { business_name: "No Origin Shop", qr_type: "google_review" }
    );
    expect(created.success).toBe(true);
    if (!created.success) return;

    const token = created.card.public_token;

    // Explicitly verify no Origin header
    const req = new Request(`http://localhost:8787/r/${token}`, { redirect: "manual" });
    expect(req.headers.get("Origin")).toBeNull();

    const res = await worker.fetch(req, testEnv, { waitUntil: () => {}, passThroughOnException: () => {} } as any);
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("https://example.com/noorigin");
  });

  it("11. Public requests do not bypass protection on admin routes", async () => {
    // Attempting to access admin GET route without cookie fails with 401
    const resGetCards = await worker.fetch(new Request("http://localhost:8787/api/cards"), testEnv, {
      waitUntil: () => {},
      passThroughOnException: () => {},
    } as any);
    expect(resGetCards.status).toBe(401);

    // Attempting state-changing admin POST route without Origin fails with 403
    const resPostCard = await worker.fetch(new Request("http://localhost:8787/api/cards", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ business_name: "Hacked" }),
    }), testEnv, {
      waitUntil: () => {},
      passThroughOnException: () => {},
    } as any);
    expect(resPostCard.status).toBe(403);
  });

  it("12. Records scan tracking for both direct redirects and multi-link visits", async () => {
    // 1. Single-link card
    const card1 = await createCard(
      testEnv,
      mainAdminId,
      {
        business_name: "Tracked Single",
        qr_type: "whatsapp",
        links: [{ platform: "whatsapp", destination_url: "https://wa.me/111", is_enabled: true }],
      },
      { business_name: "Tracked Single", qr_type: "whatsapp" }
    );
    // 2. Multi-link card
    const card2 = await createCard(
      testEnv,
      mainAdminId,
      {
        business_name: "Tracked Multi",
        qr_type: "all_in_one",
        links: [
          { platform: "google_reviews", destination_url: "https://g.page/222", is_enabled: true },
          { platform: "instagram", destination_url: "https://instagram.com/222", is_enabled: true },
        ],
      },
      { business_name: "Tracked Multi", qr_type: "all_in_one" }
    );

    if (!card1.success || !card2.success) return;

    // Visit single-link
    await worker.fetch(new Request(`http://localhost:8787/r/${card1.card.public_token}`, {
      headers: { "User-Agent": "TapMeTestAgent/1.0", Referer: "https://nfc.tapme" },
      redirect: "manual",
    }), testEnv, { waitUntil: () => {}, passThroughOnException: () => {} } as any);

    // Visit multi-link
    await worker.fetch(new Request(`http://localhost:8787/r/${card2.card.public_token}`, {
      headers: { "User-Agent": "TapMeTestAgent/2.0", Referer: "https://qr.tapme" },
    }), testEnv, { waitUntil: () => {}, passThroughOnException: () => {} } as any);

    // Inspect scan_events table
    const events = await testEnv.DB.prepare(
      "SELECT card_number, user_agent, referrer FROM scan_events ORDER BY card_number ASC"
    ).all<{ card_number: number; user_agent: string; referrer: string }>();

    expect(events.results).toHaveLength(2);
    expect(events.results[0].card_number).toBe(card1.card.card_number);
    expect(events.results[0].user_agent).toBe("TapMeTestAgent/1.0");
    expect(events.results[0].referrer).toBe("https://nfc.tapme");

    expect(events.results[1].card_number).toBe(card2.card.card_number);
    expect(events.results[1].user_agent).toBe("TapMeTestAgent/2.0");
    expect(events.results[1].referrer).toBe("https://qr.tapme");
  });

  it("13. Scan tracking failure does not block redirects", async () => {
    const created = await createCard(
      testEnv,
      mainAdminId,
      {
        business_name: "Resilient Redirect",
        qr_type: "google_review",
        links: [{ platform: "google_reviews", destination_url: "https://resilient.example.com", is_enabled: true }],
      },
      { business_name: "Resilient Redirect", qr_type: "google_review" }
    );
    expect(created.success).toBe(true);
    if (!created.success) return;

    // Verify recordScanEvent handles database failure gracefully
    const mockEnvBrokenDb = {
      ...testEnv,
      DB: {
        prepare: () => {
          throw new Error("Simulated D1 outage");
        },
      },
    } as unknown as AppEnv;

    const scanRecorded = await recordScanEvent(mockEnvBrokenDb, created.card.card_number, new Request("http://localhost:8787"));
    expect(scanRecorded).toBe(false);

    // Now test through the actual worker handler with simulated error
    const spy = vi.spyOn(testEnv.DB, "prepare").mockImplementationOnce((sql: string) => {
      if (sql.includes("INSERT INTO scan_events")) {
        throw new Error("Simulated D1 scan failure");
      }
      return testEnv.DB.prepare(sql);
    });

    const res = await worker.fetch(new Request(`http://localhost:8787/r/${created.card.public_token}`, {
      redirect: "manual",
    }), testEnv, { waitUntil: () => {}, passThroughOnException: () => {} } as any);

    // The redirect must STILL succeed with HTTP 302!
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("https://resilient.example.com");

    spy.mockRestore();
  });

  it("14. Redirect destinations cannot be controlled through visitor query parameters", async () => {
    const legitimateUrl = "https://legitimate.business.com/safe";
    const created = await createCard(
      testEnv,
      mainAdminId,
      {
        business_name: "Secure Parameter Shop",
        qr_type: "google_review",
        links: [{ platform: "google_reviews", destination_url: legitimateUrl, is_enabled: true }],
      },
      { business_name: "Secure Parameter Shop", qr_type: "google_review" }
    );
    expect(created.success).toBe(true);
    if (!created.success) return;

    const token = created.card.public_token;

    // Attacker sends open-redirect query parameters
    const maliciousUrls = [
      `http://localhost:8787/r/${token}?redirect_to=https://evil.com`,
      `http://localhost:8787/r/${token}?url=https://attacker.org/phish`,
      `http://localhost:8787/r/${token}?destination=https://malware.test`,
      `http://localhost:8787/r/${token}?target=javascript:alert(1)`,
    ];

    for (const testUrl of maliciousUrls) {
      const res = await worker.fetch(new Request(testUrl, { redirect: "manual" }), testEnv, {
        waitUntil: () => {},
        passThroughOnException: () => {},
      } as any);

      expect(res.status).toBe(302);
      // Location must strictly equal the database-stored legitimate URL
      expect(res.headers.get("Location")).toBe(legitimateUrl);
    }
  });

  it("15. Prefetch requests are not recorded as scan events but redirect successfully", async () => {
    const destinationUrl = "https://example.com/prefetch-destination";
    const created = await createCard(
      testEnv,
      mainAdminId,
      {
        business_name: "Prefetch Test Shop",
        qr_type: "google_review",
        links: [{ platform: "google_reviews", destination_url: destinationUrl, is_enabled: true }],
      },
      { business_name: "Prefetch Test Shop", qr_type: "google_review" }
    );
    expect(created.success).toBe(true);
    if (!created.success) return;

    const token = created.card.public_token;

    // Test with Purpose: prefetch
    const res1 = await worker.fetch(
      new Request(`http://localhost:8787/r/${token}`, {
        headers: {
          Purpose: "prefetch",
          "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)",
        },
        redirect: "manual",
      }),
      testEnv,
      { waitUntil: () => {}, passThroughOnException: () => {} } as any
    );

    expect(res1.status).toBe(302);
    expect(res1.headers.get("Location")).toBe(destinationUrl);

    // Test with Sec-Purpose: prefetch
    const res2 = await worker.fetch(
      new Request(`http://localhost:8787/r/${token}`, {
        headers: {
          "Sec-Purpose": "prefetch",
          "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)",
        },
        redirect: "manual",
      }),
      testEnv,
      { waitUntil: () => {}, passThroughOnException: () => {} } as any
    );

    expect(res2.status).toBe(302);
    expect(res2.headers.get("Location")).toBe(destinationUrl);

    // Check scan_events - nothing should be recorded!
    const events = await testEnv.DB.prepare(
      "SELECT id FROM scan_events WHERE card_number = ?"
    )
      .bind(created.card.card_number)
      .all();

    expect(events.results).toHaveLength(0);
  });

  it("16. Web crawlers and bots are not recorded as scan events but redirect successfully", async () => {
    const destinationUrl = "https://example.com/bot-destination";
    const created = await createCard(
      testEnv,
      mainAdminId,
      {
        business_name: "Bot Test Shop",
        qr_type: "google_review",
        links: [{ platform: "google_reviews", destination_url: destinationUrl, is_enabled: true }],
      },
      { business_name: "Bot Test Shop", qr_type: "google_review" }
    );
    expect(created.success).toBe(true);
    if (!created.success) return;

    const token = created.card.public_token;

    const botAgents = [
      "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
      "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)",
      "WhatsApp/2.21.12.21 A",
      "Twitterbot/1.0",
      "Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)",
    ];

    for (const botAgent of botAgents) {
      const res = await worker.fetch(
        new Request(`http://localhost:8787/r/${token}`, {
          headers: { "User-Agent": botAgent },
          redirect: "manual",
        }),
        testEnv,
        { waitUntil: () => {}, passThroughOnException: () => {} } as any
      );

      expect(res.status).toBe(302);
      expect(res.headers.get("Location")).toBe(destinationUrl);
    }

    // Verify no scan events were recorded for these bots
    const events = await testEnv.DB.prepare(
      "SELECT id FROM scan_events WHERE card_number = ?"
    )
      .bind(created.card.card_number)
      .all();

    expect(events.results).toHaveLength(0);
  });

  it("17. Legitimate mobile browser scan is recorded in scan_events", async () => {
    const destinationUrl = "https://example.com/legitimate-scan";
    const created = await createCard(
      testEnv,
      mainAdminId,
      {
        business_name: "Human Visit Cafe",
        qr_type: "google_review",
        links: [{ platform: "google_reviews", destination_url: destinationUrl, is_enabled: true }],
      },
      { business_name: "Human Visit Cafe", qr_type: "google_review" }
    );
    expect(created.success).toBe(true);
    if (!created.success) return;

    const token = created.card.public_token;
    const humanUa =
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4.1 Mobile/15E148 Safari/604.1";

    const res = await worker.fetch(
      new Request(`http://localhost:8787/r/${token}`, {
        headers: { "User-Agent": humanUa, Referer: "https://tapme.link/qr" },
        redirect: "manual",
      }),
      testEnv,
      { waitUntil: () => {}, passThroughOnException: () => {} } as any
    );

    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe(destinationUrl);

    // Verify exactly 1 scan event recorded
    const events = await testEnv.DB.prepare(
      "SELECT card_number, user_agent, referrer FROM scan_events WHERE card_number = ?"
    )
      .bind(created.card.card_number)
      .all<{ card_number: number; user_agent: string; referrer: string }>();

    expect(events.results).toHaveLength(1);
    expect(events.results[0].user_agent).toBe(humanUa);
    expect(events.results[0].referrer).toBe("https://tapme.link/qr");
  });
});

describe("Phase 3: Immutable QR Types and Redirect Behavior", () => {
  it("Single-purpose: google_review redirects HTTP 302 directly to Google Review URL", async () => {
    const url = "https://g.page/r/test-google-direct";
    const created = await createCard(
      testEnv,
      mainAdminId,
      {
        business_name: "Google Single",
        qr_type: "google_review",
        links: [{ platform: "google_reviews", destination_url: url, is_enabled: true }],
      },
      { business_name: "Google Single", qr_type: "google_review" }
    );
    expect(created.success).toBe(true);
    if (!created.success) return;

    const res = await worker.fetch(new Request(`http://localhost:8787/r/${created.card.public_token}`, {
      redirect: "manual",
    }), testEnv, { waitUntil: () => {}, passThroughOnException: () => {} } as any);

    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe(url);
    expect(res.headers.get("Cache-Control")).toContain("no-store");
  });

  it("Single-purpose: instagram redirects HTTP 302 directly to Instagram URL", async () => {
    const url = "https://instagram.com/direct-shop";
    const created = await createCard(
      testEnv,
      mainAdminId,
      {
        business_name: "Insta Single",
        qr_type: "instagram",
        links: [{ platform: "instagram", destination_url: url, is_enabled: true }],
      },
      { business_name: "Insta Single", qr_type: "instagram" }
    );
    expect(created.success).toBe(true);
    if (!created.success) return;

    const res = await worker.fetch(new Request(`http://localhost:8787/r/${created.card.public_token}`, {
      redirect: "manual",
    }), testEnv, { waitUntil: () => {}, passThroughOnException: () => {} } as any);

    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe(url);
    expect(res.headers.get("Cache-Control")).toContain("no-store");
  });

  it("Single-purpose: whatsapp redirects HTTP 302 directly to WhatsApp URL", async () => {
    const url = "https://wa.me/919876543210";
    const created = await createCard(
      testEnv,
      mainAdminId,
      {
        business_name: "WhatsApp Single",
        qr_type: "whatsapp",
        links: [{ platform: "whatsapp", destination_url: url, is_enabled: true }],
      },
      { business_name: "WhatsApp Single", qr_type: "whatsapp" }
    );
    expect(created.success).toBe(true);
    if (!created.success) return;

    const res = await worker.fetch(new Request(`http://localhost:8787/r/${created.card.public_token}`, {
      redirect: "manual",
    }), testEnv, { waitUntil: () => {}, passThroughOnException: () => {} } as any);

    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe(url);
    expect(res.headers.get("Cache-Control")).toContain("no-store");
  });

  it("Single-purpose: missing destination (unconfigured) returns HTTP 404 unavailable", async () => {
    const created = await createCard(
      testEnv,
      mainAdminId,
      {
        business_name: "Unconfigured Single",
        qr_type: "google_review",
        links: [],
      },
      { business_name: "Unconfigured Single", qr_type: "google_review" }
    );
    expect(created.success).toBe(true);
    if (!created.success) return;

    const res = await worker.fetch(new Request(`http://localhost:8787/r/${created.card.public_token}`, {
      redirect: "manual",
    }), testEnv, { waitUntil: () => {}, passThroughOnException: () => {} } as any);

    expect(res.status).toBe(404);
    expect(res.headers.get("Location")).toBeNull();
    const html = await res.text();
    expect(html).toContain("Destinations are not currently available");
  });

  it("Single-purpose: disabled destination returns HTTP 404 unavailable", async () => {
    const created = await createCard(
      testEnv,
      mainAdminId,
      {
        business_name: "Disabled Single",
        qr_type: "instagram",
        links: [{ platform: "instagram", destination_url: "https://instagram.com/disabled", is_enabled: false }],
      },
      { business_name: "Disabled Single", qr_type: "instagram" }
    );
    expect(created.success).toBe(true);
    if (!created.success) return;

    const res = await worker.fetch(new Request(`http://localhost:8787/r/${created.card.public_token}`, {
      redirect: "manual",
    }), testEnv, { waitUntil: () => {}, passThroughOnException: () => {} } as any);

    expect(res.status).toBe(404);
    expect(res.headers.get("Location")).toBeNull();
    const html = await res.text();
    expect(html).toContain("Destinations are not currently available");
  });

  it("All-in-one: 1 enabled link directly redirects HTTP 302 to the single destination", async () => {
    const url = "https://example.com/one-and-only";
    const created = await createCard(
      testEnv,
      mainAdminId,
      {
        business_name: "All In One Single Destination",
        qr_type: "all_in_one",
        links: [{ platform: "other", destination_url: url, label: "Our Website", is_enabled: true }],
      },
      { business_name: "All In One Single Destination", qr_type: "all_in_one" }
    );
    expect(created.success).toBe(true);
    if (!created.success) return;

    const res = await worker.fetch(new Request(`http://localhost:8787/r/${created.card.public_token}`, {
      redirect: "manual",
    }), testEnv, { waitUntil: () => {}, passThroughOnException: () => {} } as any);

    // Must be HTTP 302 redirect directly to the single destination
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe(url);
    expect(res.headers.get("Cache-Control")).toContain("no-store");
  });

  it("All-in-one: multiple enabled links return HTTP 200 selection page", async () => {
    const created = await createCard(
      testEnv,
      mainAdminId,
      {
        business_name: "All In One Multi",
        qr_type: "all_in_one",
        links: [
          { platform: "google_reviews", destination_url: "https://g.page/multi", is_enabled: true },
          { platform: "instagram", destination_url: "https://instagram.com/multi", is_enabled: true },
          { platform: "whatsapp", destination_url: "https://wa.me/911234567890", is_enabled: true },
        ],
      },
      { business_name: "All In One Multi", qr_type: "all_in_one" }
    );
    expect(created.success).toBe(true);
    if (!created.success) return;

    const res = await worker.fetch(new Request(`http://localhost:8787/r/${created.card.public_token}`, {
      redirect: "manual",
    }), testEnv, { waitUntil: () => {}, passThroughOnException: () => {} } as any);

    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("https://g.page/multi");
    expect(html).toContain("https://instagram.com/multi");
    expect(html).toContain("https://wa.me/911234567890");
  });

  it("All-in-one: 0 enabled links (all disabled) returns HTTP 404 unavailable", async () => {
    const created = await createCard(
      testEnv,
      mainAdminId,
      {
        business_name: "All In One All Disabled",
        qr_type: "all_in_one",
        links: [
          { platform: "google_reviews", destination_url: "https://g.page/multi-dis", is_enabled: false },
          { platform: "instagram", destination_url: "https://instagram.com/multi-dis", is_enabled: false },
        ],
      },
      { business_name: "All In One All Disabled", qr_type: "all_in_one" }
    );
    expect(created.success).toBe(true);
    if (!created.success) return;

    const res = await worker.fetch(new Request(`http://localhost:8787/r/${created.card.public_token}`, {
      redirect: "manual",
    }), testEnv, { waitUntil: () => {}, passThroughOnException: () => {} } as any);

    expect(res.status).toBe(404);
    const html = await res.text();
    expect(html).toContain("Destinations are not currently available");
  });

  it("Unconfigured card returns HTTP 404 on customer API /api/public/cards/:token", async () => {
    const created = await createCard(
      testEnv,
      mainAdminId,
      {
        business_name: "Unconfigured Public API",
        qr_type: "all_in_one",
        links: [],
      },
      { business_name: "Unconfigured Public API", qr_type: "all_in_one" }
    );
    expect(created.success).toBe(true);
    if (!created.success) return;

    const resApi = await worker.fetch(new Request(`http://localhost:8787/api/public/cards/${created.card.public_token}`), testEnv, {
      waitUntil: () => {},
      passThroughOnException: () => {},
    } as any);

    expect(resApi.status).toBe(404);
    const json = (await resApi.json()) as any;
    expect(json.success).toBe(false);
    expect(json.status).toBe("unavailable");
    expect(json.error).toBe("Card is currently unavailable.");
  });

  it("Public responses never leak internal card numbers or creator details", async () => {
    const created = await createCard(
      testEnv,
      mainAdminId,
      {
        business_name: "Privacy Guard Test",
        qr_type: "google_review",
        links: [{ platform: "google_reviews", destination_url: "https://g.page/privacy", is_enabled: true }],
      },
      { business_name: "Privacy Guard Test", qr_type: "google_review" }
    );
    expect(created.success).toBe(true);
    if (!created.success) return;

    const token = created.card.public_token;

    // Test API route
    const resApi = await worker.fetch(new Request(`http://localhost:8787/api/public/cards/${token}`), testEnv, {
      waitUntil: () => {},
      passThroughOnException: () => {},
    } as any);

    expect(resApi.status).toBe(200);
    const json = (await resApi.json()) as any;
    expect(json.data.card_number).toBeUndefined();
    expect(json.data.created_by).toBeUndefined();
    expect(json.data.public_token).toBeUndefined();
    expect(json.data.qr_type).toBe("google_review");
  });

  it("renders all 10 platform types on all_in_one selection page without target=_blank", async () => {
    const created = await createCard(
      testEnv,
      mainAdminId,
      {
        business_name: "Ten Platform Mega Hub",
        qr_type: "all_in_one",
        links: [
          { platform: "google_reviews", destination_url: "https://g.page/r/test", label: "Google" },
          { platform: "instagram", destination_url: "https://instagram.com/test", label: "Instagram" },
          { platform: "whatsapp", destination_url: "https://wa.me/1234567890", label: "WhatsApp" },
          { platform: "github", destination_url: "https://github.com/test", label: "GitHub" },
          { platform: "linkedin", destination_url: "https://linkedin.com/in/test", label: "LinkedIn" },
          { platform: "facebook", destination_url: "https://facebook.com/test", label: "Facebook" },
          { platform: "youtube", destination_url: "https://youtube.com/@test", label: "YouTube" },
          { platform: "email", destination_url: "contact@megahub.com", label: "Email Us" },
          { platform: "website", destination_url: "https://megahub.com", label: "Our Website" },
          { platform: "other", destination_url: "https://extra.megahub.com", label: "More Info" },
        ],
      },
      { business_name: "Ten Platform Mega Hub", qr_type: "all_in_one" }
    );
    expect(created.success).toBe(true);
    if (!created.success) return;

    const token = created.card.public_token;
    const resHtml = await worker.fetch(new Request(`http://localhost:8787/r/${token}`), testEnv, {
      waitUntil: () => {},
      passThroughOnException: () => {},
    } as any);

    expect(resHtml.status).toBe(200);
    const htmlText = await resHtml.text();

    // Verify all 10 platform links are rendered
    expect(htmlText).toContain('href="https://g.page/r/test"');
    expect(htmlText).toContain('href="https://instagram.com/test"');
    expect(htmlText).toContain('href="https://wa.me/1234567890"');
    expect(htmlText).toContain('href="https://github.com/test"');
    expect(htmlText).toContain('href="https://linkedin.com/in/test"');
    expect(htmlText).toContain('href="https://facebook.com/test"');
    expect(htmlText).toContain('href="https://youtube.com/@test"');
    expect(htmlText).not.toContain('href="mailto:contact@megahub.com"');
    expect(htmlText).toContain('data-email="contact@megahub.com"');
    expect(htmlText).toContain("Copy Email");
    expect(htmlText).toContain('href="https://megahub.com"');
    expect(htmlText).toContain('href="https://extra.megahub.com"');

    // Verify strict prohibition of target="_blank" and target= on all links
    expect(htmlText).not.toContain('target="_blank"');
    expect(htmlText).not.toContain("target=");
  });

  describe("Phase 1C.2.5: All-in-One Single-Link Auto-Redirect & Destination Count Invariants", () => {
    it("1. All-in-One with one enabled Instagram link directly redirects (HTTP 302)", async () => {
      const url = "https://instagram.com/single_aio_insta";
      const created = await createCard(
        testEnv,
        mainAdminId,
        {
          business_name: "AIO Single Insta",
          qr_type: "all_in_one",
          links: [{ platform: "instagram", destination_url: url, label: "Instagram", is_enabled: true }],
        },
        { business_name: "AIO Single Insta", qr_type: "all_in_one" }
      );
      expect(created.success).toBe(true);
      if (!created.success) return;

      const res = await worker.fetch(
        new Request(`http://localhost:8787/r/${created.card.public_token}`, { redirect: "manual" }),
        testEnv,
        { waitUntil: () => {}, passThroughOnException: () => {} } as any
      );

      expect(res.status).toBe(302);
      expect(res.headers.get("Location")).toBe(url);
      expect(res.headers.get("Cache-Control")).toContain("no-store");
    });

    it("2. All-in-One with one enabled WhatsApp link directly redirects (HTTP 302)", async () => {
      const url = "https://wa.me/919876500000";
      const created = await createCard(
        testEnv,
        mainAdminId,
        {
          business_name: "AIO Single WhatsApp",
          qr_type: "all_in_one",
          links: [{ platform: "whatsapp", destination_url: url, label: "WhatsApp", is_enabled: true }],
        },
        { business_name: "AIO Single WhatsApp", qr_type: "all_in_one" }
      );
      expect(created.success).toBe(true);
      if (!created.success) return;

      const res = await worker.fetch(
        new Request(`http://localhost:8787/r/${created.card.public_token}`, { redirect: "manual" }),
        testEnv,
        { waitUntil: () => {}, passThroughOnException: () => {} } as any
      );

      expect(res.status).toBe(302);
      expect(res.headers.get("Location")).toBe(url);
    });

    it("3. All-in-One with one enabled Google Review link directly redirects (HTTP 302)", async () => {
      const url = "https://g.page/r/single_aio_review";
      const created = await createCard(
        testEnv,
        mainAdminId,
        {
          business_name: "AIO Single Google Review",
          qr_type: "all_in_one",
          links: [{ platform: "google_reviews", destination_url: url, label: "Review Us", is_enabled: true }],
        },
        { business_name: "AIO Single Google Review", qr_type: "all_in_one" }
      );
      expect(created.success).toBe(true);
      if (!created.success) return;

      const res = await worker.fetch(
        new Request(`http://localhost:8787/r/${created.card.public_token}`, { redirect: "manual" }),
        testEnv,
        { waitUntil: () => {}, passThroughOnException: () => {} } as any
      );

      expect(res.status).toBe(302);
      expect(res.headers.get("Location")).toBe(url);
    });

    it("4. All-in-One with two enabled links displays destination selection page (HTTP 200)", async () => {
      const created = await createCard(
        testEnv,
        mainAdminId,
        {
          business_name: "AIO Duo Hub",
          qr_type: "all_in_one",
          links: [
            { platform: "instagram", destination_url: "https://instagram.com/duo", label: "Instagram", is_enabled: true },
            { platform: "whatsapp", destination_url: "https://wa.me/919999911111", label: "WhatsApp", is_enabled: true },
          ],
        },
        { business_name: "AIO Duo Hub", qr_type: "all_in_one" }
      );
      expect(created.success).toBe(true);
      if (!created.success) return;

      const res = await worker.fetch(
        new Request(`http://localhost:8787/r/${created.card.public_token}`, { redirect: "manual" }),
        testEnv,
        { waitUntil: () => {}, passThroughOnException: () => {} } as any
      );

      expect(res.status).toBe(200);
      expect(res.headers.get("Location")).toBeNull();
      const html = await res.text();
      expect(html).toContain("AIO Duo Hub");
      expect(html).toContain("https://instagram.com/duo");
      expect(html).toContain("https://wa.me/919999911111");
    });

    it("5. All-in-One with three enabled links displays destination selection page (HTTP 200)", async () => {
      const created = await createCard(
        testEnv,
        mainAdminId,
        {
          business_name: "AIO Trio Hub",
          qr_type: "all_in_one",
          links: [
            { platform: "website", destination_url: "https://triohub.com", label: "Website", is_enabled: true },
            { platform: "github", destination_url: "https://github.com/triohub", label: "GitHub", is_enabled: true },
            { platform: "linkedin", destination_url: "https://linkedin.com/company/triohub", label: "LinkedIn", is_enabled: true },
          ],
        },
        { business_name: "AIO Trio Hub", qr_type: "all_in_one" }
      );
      expect(created.success).toBe(true);
      if (!created.success) return;

      const res = await worker.fetch(
        new Request(`http://localhost:8787/r/${created.card.public_token}`, { redirect: "manual" }),
        testEnv,
        { waitUntil: () => {}, passThroughOnException: () => {} } as any
      );

      expect(res.status).toBe(200);
      expect(res.headers.get("Location")).toBeNull();
      const html = await res.text();
      expect(html).toContain("https://triohub.com");
      expect(html).toContain("https://github.com/triohub");
      expect(html).toContain("https://linkedin.com/company/triohub");
    });

    it("6. All-in-One with one enabled and one disabled link directly redirects to enabled link (HTTP 302)", async () => {
      const activeUrl = "https://instagram.com/active_only";
      const created = await createCard(
        testEnv,
        mainAdminId,
        {
          business_name: "AIO One Active One Disabled",
          qr_type: "all_in_one",
          links: [
            { platform: "instagram", destination_url: activeUrl, label: "Instagram", is_enabled: true },
            { platform: "whatsapp", destination_url: "https://wa.me/918888888888", label: "WhatsApp", is_enabled: false },
          ],
        },
        { business_name: "AIO One Active One Disabled", qr_type: "all_in_one" }
      );
      expect(created.success).toBe(true);
      if (!created.success) return;

      const res = await worker.fetch(
        new Request(`http://localhost:8787/r/${created.card.public_token}`, { redirect: "manual" }),
        testEnv,
        { waitUntil: () => {}, passThroughOnException: () => {} } as any
      );

      expect(res.status).toBe(302);
      expect(res.headers.get("Location")).toBe(activeUrl);
    });

    it("7. All-in-One with all links disabled returns unconfigured/unavailable state (HTTP 404)", async () => {
      const created = await createCard(
        testEnv,
        mainAdminId,
        {
          business_name: "AIO All Links Disabled",
          qr_type: "all_in_one",
          links: [
            { platform: "instagram", destination_url: "https://instagram.com/dis1", label: "Instagram", is_enabled: false },
            { platform: "whatsapp", destination_url: "https://wa.me/917777777777", label: "WhatsApp", is_enabled: false },
          ],
        },
        { business_name: "AIO All Links Disabled", qr_type: "all_in_one" }
      );
      expect(created.success).toBe(true);
      if (!created.success) return;

      const res = await worker.fetch(
        new Request(`http://localhost:8787/r/${created.card.public_token}`, { redirect: "manual" }),
        testEnv,
        { waitUntil: () => {}, passThroughOnException: () => {} } as any
      );

      expect(res.status).toBe(404);
      expect(res.headers.get("Location")).toBeNull();
      const html = await res.text();
      expect(html).toContain("Destinations are not currently available");
    });

    it("8. Existing dedicated Instagram card preserves direct redirect (HTTP 302)", async () => {
      const url = "https://instagram.com/dedicated_insta";
      const created = await createCard(
        testEnv,
        mainAdminId,
        {
          business_name: "Dedicated Insta",
          qr_type: "instagram",
          links: [{ platform: "instagram", destination_url: url, label: "Instagram", is_enabled: true }],
        },
        { business_name: "Dedicated Insta", qr_type: "instagram" }
      );
      expect(created.success).toBe(true);
      if (!created.success) return;

      const res = await worker.fetch(
        new Request(`http://localhost:8787/r/${created.card.public_token}`, { redirect: "manual" }),
        testEnv,
        { waitUntil: () => {}, passThroughOnException: () => {} } as any
      );

      expect(res.status).toBe(302);
      expect(res.headers.get("Location")).toBe(url);
    });

    it("9. Existing dedicated Google Review card preserves direct redirect (HTTP 302)", async () => {
      const url = "https://g.page/r/dedicated_google";
      const created = await createCard(
        testEnv,
        mainAdminId,
        {
          business_name: "Dedicated Google",
          qr_type: "google_review",
          links: [{ platform: "google_reviews", destination_url: url, label: "Google", is_enabled: true }],
        },
        { business_name: "Dedicated Google", qr_type: "google_review" }
      );
      expect(created.success).toBe(true);
      if (!created.success) return;

      const res = await worker.fetch(
        new Request(`http://localhost:8787/r/${created.card.public_token}`, { redirect: "manual" }),
        testEnv,
        { waitUntil: () => {}, passThroughOnException: () => {} } as any
      );

      expect(res.status).toBe(302);
      expect(res.headers.get("Location")).toBe(url);
    });

    it("10. Existing dedicated WhatsApp card preserves direct redirect (HTTP 302)", async () => {
      const url = "https://wa.me/919998887776";
      const created = await createCard(
        testEnv,
        mainAdminId,
        {
          business_name: "Dedicated WhatsApp",
          qr_type: "whatsapp",
          links: [{ platform: "whatsapp", destination_url: url, label: "WhatsApp", is_enabled: true }],
        },
        { business_name: "Dedicated WhatsApp", qr_type: "whatsapp" }
      );
      expect(created.success).toBe(true);
      if (!created.success) return;

      const res = await worker.fetch(
        new Request(`http://localhost:8787/r/${created.card.public_token}`, { redirect: "manual" }),
        testEnv,
        { waitUntil: () => {}, passThroughOnException: () => {} } as any
      );

      expect(res.status).toBe(302);
      expect(res.headers.get("Location")).toBe(url);
    });

    it("11. Archived/inactive All-in-One cards remain unavailable (HTTP 404)", async () => {
      const created = await createCard(
        testEnv,
        mainAdminId,
        {
          business_name: "Archived AIO",
          qr_type: "all_in_one",
          links: [{ platform: "website", destination_url: "https://archived-aio.com", label: "Web", is_enabled: true }],
        },
        { business_name: "Archived AIO", qr_type: "all_in_one" }
      );
      expect(created.success).toBe(true);
      if (!created.success) return;

      // Update card status to inactive in database
      await testEnv.DB.prepare("UPDATE cards SET status = 'inactive' WHERE card_number = ?")
        .bind(created.card.card_number)
        .run();

      const resInactive = await worker.fetch(
        new Request(`http://localhost:8787/r/${created.card.public_token}`, { redirect: "manual" }),
        testEnv,
        { waitUntil: () => {}, passThroughOnException: () => {} } as any
      );
      expect(resInactive.status).toBe(404);
      expect(resInactive.headers.get("Location")).toBeNull();
      const inactiveHtml = await resInactive.text();
      expect(inactiveHtml).toContain("This card is currently unavailable");

      // Update card status to archived in database
      await testEnv.DB.prepare("UPDATE cards SET status = 'archived' WHERE card_number = ?")
        .bind(created.card.card_number)
        .run();

      const resArchived = await worker.fetch(
        new Request(`http://localhost:8787/r/${created.card.public_token}`, { redirect: "manual" }),
        testEnv,
        { waitUntil: () => {}, passThroughOnException: () => {} } as any
      );
      expect(resArchived.status).toBe(404);
      expect(resArchived.headers.get("Location")).toBeNull();
      const archivedHtml = await resArchived.text();
      expect(archivedHtml).toContain("This card is currently unavailable");
    });

    it("12. Public customer API /api/public/cards/:token does not expose internal IDs or AI fields", async () => {
      const created = await createCard(
        testEnv,
        mainAdminId,
        {
          business_name: "Customer API AIO",
          qr_type: "all_in_one",
          links: [{ platform: "email", destination_url: "hello@customer.com", label: "Email", is_enabled: true }],
        },
        { business_name: "Customer API AIO", qr_type: "all_in_one" }
      );
      expect(created.success).toBe(true);
      if (!created.success) return;

      const resApi = await worker.fetch(
        new Request(`http://localhost:8787/api/public/cards/${created.card.public_token}`),
        testEnv,
        { waitUntil: () => {}, passThroughOnException: () => {} } as any
      );

      expect(resApi.status).toBe(200);
      const json = (await resApi.json()) as any;
      expect(json.success).toBe(true);
      expect(json.data.business_name).toBe("Customer API AIO");
      expect(json.data.status).toBe("active");
      expect(json.data.qr_type).toBe("all_in_one");
      expect(json.data.links[0].destination_url).toBe("mailto:hello@customer.com");

      // Verify strict data privacy
      expect(json.data.card_number).toBeUndefined();
      expect(json.data.public_token).toBeUndefined();
      expect(json.data.created_by).toBeUndefined();
      expect(json.data.ai_review_enabled).toBeUndefined();
      expect(json.data.business_category).toBeUndefined();
    });
  });

  describe("Phase 1C.2.8: Email Display + Copy & Platform Invariants", () => {
    function extractInlineScript(html: string): string {
      const match = html.match(/<script>([\s\S]*?)<\/script>/);
      return match ? match[1] : "";
    }

    function createMockDom(email: string) {
      const attrs: Record<string, string> = { "data-email": email };
      let clickHandler: ((event: any) => void) | null = null;
      const btn = {
        textContent: "Copy Email",
        _copyTimer: undefined as any,
        getAttribute(name: string) {
          return attrs[name] ?? null;
        },
        setAttribute(name: string, val: string) {
          attrs[name] = val;
        },
        removeAttribute(name: string) {
          delete attrs[name];
        },
        addEventListener(type: string, fn: (event: any) => void) {
          if (type === "click") clickHandler = fn;
        },
      };
      const feedbackEl = {
        textContent: "",
        className: "copy-feedback",
      };
      const appendedNodes: any[] = [];
      const mockTextarea = {
        value: "",
        style: {} as Record<string, string>,
        parentNode: null as any,
        setAttribute() {},
        focus() {},
        select() {},
        setSelectionRange() {},
      };
      let execCommandResult = false;
      const mockDocument = {
        body: {
          appendChild(node: any) {
            node.parentNode = mockDocument.body;
            appendedNodes.push(node);
          },
          removeChild(node: any) {
            node.parentNode = null;
          },
        },
        createElement(tag: string) {
          if (tag === "textarea") return mockTextarea;
          return {};
        },
        execCommand(cmd: string) {
          return cmd === "copy" ? execCommandResult : false;
        },
        getElementById(id: string) {
          return id === "copy-feedback" ? feedbackEl : null;
        },
        querySelectorAll(selector: string) {
          return selector === ".copy-email-btn" ? [btn] : [];
        },
      };

      return {
        btn,
        feedbackEl,
        mockTextarea,
        mockDocument,
        setExecCommandResult(val: boolean) {
          execCommandResult = val;
        },
        async triggerClick() {
          let prevented = false;
          let stopped = false;
          const event = {
            preventDefault() {
              prevented = true;
            },
            stopPropagation() {
              stopped = true;
            },
          };
          expect(clickHandler).not.toBeNull();
          clickHandler!.call(btn, event);
          await new Promise((r) => setTimeout(r, 10));
          return { prevented, stopped };
        },
      };
    }

    it("1. Single email destination returns HTTP 200 HTML page displaying the email address", async () => {
      const email = "Support@TechCorp.COM";
      const created = await createCard(
        testEnv,
        mainAdminId,
        {
          business_name: "TechCorp Global",
          qr_type: "all_in_one",
          links: [{ platform: "email", destination_url: email, label: "Customer Support", is_enabled: true }],
        },
        { business_name: "TechCorp Global", qr_type: "all_in_one" }
      );
      expect(created.success).toBe(true);
      if (!created.success) return;

      const res = await worker.fetch(
        new Request(`http://localhost:8787/r/${created.card.public_token}`, { redirect: "manual" }),
        testEnv,
        { waitUntil: () => {}, passThroughOnException: () => {} } as any
      );

      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toContain("text/html");
      expect(res.headers.get("Location")).toBeNull();
      expect(res.headers.get("Cache-Control")).toContain("no-cache");

      const html = await res.text();
      expect(html).toContain("TechCorp Global");
      expect(html).toContain("Customer Support");
      // Local-part case preserved, domain normalized, no mailto: prefix in display
      expect(html).toContain("Support@techcorp.com");
      expect(html).not.toContain("mailto:Support@techcorp.com");
    });

    it("2. Single email page contains a working Copy Email button control", async () => {
      const email = "contact@apexstudio.com";
      const created = await createCard(
        testEnv,
        mainAdminId,
        {
          business_name: "Apex Studio",
          qr_type: "all_in_one",
          links: [{ platform: "email", destination_url: email, label: "Email Us", is_enabled: true }],
        },
        { business_name: "Apex Studio", qr_type: "all_in_one" }
      );
      expect(created.success).toBe(true);
      if (!created.success) return;

      const res = await worker.fetch(
        new Request(`http://localhost:8787/r/${created.card.public_token}`, { redirect: "manual" }),
        testEnv,
        { waitUntil: () => {}, passThroughOnException: () => {} } as any
      );
      const html = await res.text();

      expect(html).toContain('<button type="button" class="copy-email-btn"');
      expect(html).toContain('data-email="contact@apexstudio.com"');
      expect(html).toContain('aria-label="Copy email address contact@apexstudio.com"');
      expect(html).toContain(">Copy Email</button>");
      expect(html).toContain('role="status" aria-live="polite"');
    });

    it("3. Single email page does not attempt automatic mailto: navigation or return HTTP 302", async () => {
      const email = "hello@safenav.com";
      const created = await createCard(
        testEnv,
        mainAdminId,
        {
          business_name: "SafeNav Inc",
          qr_type: "all_in_one",
          links: [{ platform: "email", destination_url: email, label: "Inquiries", is_enabled: true }],
        },
        { business_name: "SafeNav Inc", qr_type: "all_in_one" }
      );
      expect(created.success).toBe(true);
      if (!created.success) return;

      const res = await worker.fetch(
        new Request(`http://localhost:8787/r/${created.card.public_token}`, { redirect: "manual" }),
        testEnv,
        { waitUntil: () => {}, passThroughOnException: () => {} } as any
      );

      expect(res.status).toBe(200);
      expect(res.headers.get("Location")).toBeNull();

      const html = await res.text();
      expect(html).not.toContain("mailto:");
      expect(html).not.toContain("window.location.href");
      expect(html).not.toContain("Open email app");
      expect(html).not.toContain("If your email app didn't open automatically");
      expect(html).not.toContain("<iframe");
      expect(html).not.toContain("window.open");
    });

    it("4. Multiple destinations display the email address with a copy control and preserve other links", async () => {
      const created = await createCard(
        testEnv,
        mainAdminId,
        {
          business_name: "Dual Hub",
          qr_type: "all_in_one",
          links: [
            { platform: "email", destination_url: "office@dualhub.com", label: "Email Office", is_enabled: true },
            { platform: "website", destination_url: "https://dualhub.com", label: "Official Site", is_enabled: true },
          ],
        },
        { business_name: "Dual Hub", qr_type: "all_in_one" }
      );
      expect(created.success).toBe(true);
      if (!created.success) return;

      const res = await worker.fetch(
        new Request(`http://localhost:8787/r/${created.card.public_token}`, { redirect: "manual" }),
        testEnv,
        { waitUntil: () => {}, passThroughOnException: () => {} } as any
      );

      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toContain("text/html");
      const html = await res.text();
      expect(html).toContain("Dual Hub");
      expect(html).toContain("Select a destination below to connect");
      expect(html).toContain("Email Office");
      expect(html).toContain("office@dualhub.com");
      expect(html).toContain('data-email="office@dualhub.com"');
      expect(html).toContain(">Copy Email</button>");
      expect(html).not.toContain('href="mailto:');
      expect(html).toContain('<a href="https://dualhub.com" class="link-card">');
    });

    it("5. Copy button uses navigator.clipboard.writeText, prevents event propagation, and shows Copied! only on success", async () => {
      const created = await createCard(
        testEnv,
        mainAdminId,
        {
          business_name: "Clipboard Success Hub",
          qr_type: "all_in_one",
          links: [
            { platform: "email", destination_url: "team@cliphub.com", label: "Team Email", is_enabled: true },
            { platform: "github", destination_url: "https://github.com/cliphub", label: "GitHub", is_enabled: true },
          ],
        },
        { business_name: "Clipboard Success Hub", qr_type: "all_in_one" }
      );
      expect(created.success).toBe(true);
      if (!created.success) return;

      const res = await worker.fetch(
        new Request(`http://localhost:8787/r/${created.card.public_token}`),
        testEnv,
        { waitUntil: () => {}, passThroughOnException: () => {} } as any
      );
      const html = await res.text();
      const script = extractInlineScript(html);
      expect(script.length).toBeGreaterThan(0);

      const dom = createMockDom("team@cliphub.com");
      let copiedText = "";
      const mockNavigator = {
        clipboard: {
          writeText: async (text: string) => {
            copiedText = text;
          },
        },
      };

      const runScript = new Function("document", "navigator", script);
      runScript(dom.mockDocument, mockNavigator);

      const { prevented, stopped } = await dom.triggerClick();
      expect(prevented).toBe(true);
      expect(stopped).toBe(true);
      expect(copiedText).toBe("team@cliphub.com");
      expect(dom.btn.textContent).toBe("Copied!");
      expect(dom.btn.getAttribute("data-copy-state")).toBe("copied");
      expect(dom.feedbackEl.textContent).toContain("team@cliphub.com");
    });

    it("6. Clipboard API rejection falls back to execCommand('copy') and handles total clipboard failure gracefully", async () => {
      const created = await createCard(
        testEnv,
        mainAdminId,
        {
          business_name: "Fallback Test",
          qr_type: "all_in_one",
          links: [{ platform: "email", destination_url: "fallback@example.com", label: "Email", is_enabled: true }],
        },
        { business_name: "Fallback Test", qr_type: "all_in_one" }
      );
      expect(created.success).toBe(true);
      if (!created.success) return;

      const res = await worker.fetch(
        new Request(`http://localhost:8787/r/${created.card.public_token}`),
        testEnv,
        { waitUntil: () => {}, passThroughOnException: () => {} } as any
      );
      const html = await res.text();
      const script = extractInlineScript(html);

      // Case A: navigator.clipboard rejects, execCommand succeeds
      const domFallbackOk = createMockDom("fallback@example.com");
      domFallbackOk.setExecCommandResult(true);
      const rejectingNavigator = {
        clipboard: {
          writeText: async () => {
            throw new Error("Permission denied");
          },
        },
      };
      new Function("document", "navigator", script)(domFallbackOk.mockDocument, rejectingNavigator);
      await domFallbackOk.triggerClick();
      expect(domFallbackOk.mockTextarea.value).toBe("fallback@example.com");
      expect(domFallbackOk.btn.textContent).toBe("Copied!");

      // Case B: Both Clipboard API and execCommand fail — must NOT falsely show "Copied!"
      const domBothFail = createMockDom("fallback@example.com");
      domBothFail.setExecCommandResult(false);
      new Function("document", "navigator", script)(domBothFail.mockDocument, {});
      await domBothFail.triggerClick();
      expect(domBothFail.btn.textContent).toBe("Copy failed");
      expect(domBothFail.btn.textContent).not.toBe("Copied!");
      expect(domBothFail.btn.getAttribute("data-copy-state")).toBe("error");
      expect(domBothFail.feedbackEl.textContent).toContain("fallback@example.com");

      // Verify email address remains visible and selectable in HTML
      expect(html).toContain("user-select: all");
      expect(html).toContain('id="email-address-display">fallback@example.com</div>');
    });

    it("7. Invalid email destination is rejected by validation", async () => {
      const invalidEmails = [
        "not-an-email",
        "missingatsign.com",
        "@nodomain.com",
        "user@",
        "user@domain",
        "user@domain.c",
        "user@.com",
        "user@domain..com",
        "user@-domain.com",
        "user@domain-.com",
        "mailto:not-an-email",
        "mailto:user@domain.com?subject=hack",
        "mailto:user@domain.com#fragment",
        "user@domain.com\r\nBcc:injected@evil.com",
        "user@domain.com?subject=hack",
        "user@domain.com#fragment",
      ];

      for (const bad of invalidEmails) {
        expect(isValidDestinationUrl(bad)).toBe(false);

        const res = await createCard(
          testEnv,
          mainAdminId,
          {
            business_name: "Invalid Email Test",
            qr_type: "all_in_one",
            links: [{ platform: "email", destination_url: bad, label: "Bad Link", is_enabled: true }],
          },
          { business_name: "Invalid Email Test", qr_type: "all_in_one" }
        );
        expect(res.success).toBe(false);
      }
    });

    it("8. Malicious HTML attributes cannot be injected through email destination values", async () => {
      const injectionAttempt = 'victim@example.com" onmouseover="alert(1)" x="';
      expect(isValidDestinationUrl(injectionAttempt)).toBe(false);
      expect(sanitizeHref(injectionAttempt)).toBe("#");

      // Verify renderSingleEmailHtmlPage escapes even if somehow fed a raw payload
      const rendered = renderSingleEmailHtmlPage({
        businessName: '<script>alert("xss")</script>',
        emailDestination: 'mailto:safe@example.com',
        label: '<img src=x onerror=alert(1)>',
      });

      expect(rendered).not.toContain('<script>alert("xss")</script>');
      expect(rendered).toContain('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;');
      expect(rendered).not.toContain('<img src=x onerror=alert(1)>');
      expect(rendered).toContain('&lt;img src=x onerror=alert(1)&gt;');
    });

    it("9. Instagram direct redirect remains functional (HTTP 302)", async () => {
      const url = "https://instagram.com/mycafedirect";
      const created = await createCard(
        testEnv,
        mainAdminId,
        {
          business_name: "Cafe Direct IG",
          qr_type: "instagram",
          links: [{ platform: "instagram", destination_url: url, label: "Instagram", is_enabled: true }],
        },
        { business_name: "Cafe Direct IG", qr_type: "instagram" }
      );
      expect(created.success).toBe(true);
      if (!created.success) return;

      const res = await worker.fetch(
        new Request(`http://localhost:8787/r/${created.card.public_token}`, { redirect: "manual" }),
        testEnv,
        { waitUntil: () => {}, passThroughOnException: () => {} } as any
      );

      expect(res.status).toBe(302);
      expect(res.headers.get("Location")).toBe(url);
    });

    it("10. WhatsApp direct redirect remains functional (HTTP 302)", async () => {
      const url = "https://wa.me/919999988888";
      const created = await createCard(
        testEnv,
        mainAdminId,
        {
          business_name: "Cafe Direct WA",
          qr_type: "whatsapp",
          links: [{ platform: "whatsapp", destination_url: url, label: "WhatsApp", is_enabled: true }],
        },
        { business_name: "Cafe Direct WA", qr_type: "whatsapp" }
      );
      expect(created.success).toBe(true);
      if (!created.success) return;

      const res = await worker.fetch(
        new Request(`http://localhost:8787/r/${created.card.public_token}`, { redirect: "manual" }),
        testEnv,
        { waitUntil: () => {}, passThroughOnException: () => {} } as any
      );

      expect(res.status).toBe(302);
      expect(res.headers.get("Location")).toBe(url);
    });

    it("11. Google Review direct redirect remains functional (HTTP 302)", async () => {
      const url = "https://g.page/r/cafereviewdirect";
      const created = await createCard(
        testEnv,
        mainAdminId,
        {
          business_name: "Cafe Direct Review",
          qr_type: "google_review",
          links: [{ platform: "google_reviews", destination_url: url, label: "Google Review", is_enabled: true }],
        },
        { business_name: "Cafe Direct Review", qr_type: "google_review" }
      );
      expect(created.success).toBe(true);
      if (!created.success) return;

      const res = await worker.fetch(
        new Request(`http://localhost:8787/r/${created.card.public_token}`, { redirect: "manual" }),
        testEnv,
        { waitUntil: () => {}, passThroughOnException: () => {} } as any
      );

      expect(res.status).toBe(302);
      expect(res.headers.get("Location")).toBe(url);
    });

    it("12. All-In-One with one non-email destination still redirects directly (HTTP 302)", async () => {
      const url = "https://github.com/myteam";
      const created = await createCard(
        testEnv,
        mainAdminId,
        {
          business_name: "AIO Single GitHub",
          qr_type: "all_in_one",
          links: [{ platform: "github", destination_url: url, label: "GitHub", is_enabled: true }],
        },
        { business_name: "AIO Single GitHub", qr_type: "all_in_one" }
      );
      expect(created.success).toBe(true);
      if (!created.success) return;

      const res = await worker.fetch(
        new Request(`http://localhost:8787/r/${created.card.public_token}`, { redirect: "manual" }),
        testEnv,
        { waitUntil: () => {}, passThroughOnException: () => {} } as any
      );

      expect(res.status).toBe(302);
      expect(res.headers.get("Location")).toBe(url);
    });

    it("13. All-In-One with two or more enabled destinations still displays selection (HTTP 200)", async () => {
      const created = await createCard(
        testEnv,
        mainAdminId,
        {
          business_name: "AIO Triple Non-Email",
          qr_type: "all_in_one",
          links: [
            { platform: "github", destination_url: "https://github.com/org", label: "GitHub", is_enabled: true },
            { platform: "linkedin", destination_url: "https://linkedin.com/in/org", label: "LinkedIn", is_enabled: true },
            { platform: "website", destination_url: "https://myorg.com", label: "Website", is_enabled: true },
          ],
        },
        { business_name: "AIO Triple Non-Email", qr_type: "all_in_one" }
      );
      expect(created.success).toBe(true);
      if (!created.success) return;

      const res = await worker.fetch(
        new Request(`http://localhost:8787/r/${created.card.public_token}`, { redirect: "manual" }),
        testEnv,
        { waitUntil: () => {}, passThroughOnException: () => {} } as any
      );

      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toContain("text/html");
      const html = await res.text();
      expect(html).toContain("AIO Triple Non-Email");
      expect(html).toContain("https://github.com/org");
      expect(html).toContain("https://linkedin.com/in/org");
      expect(html).toContain("https://myorg.com");
    });

    it("14. All disabled destinations still produce unavailable state (HTTP 404)", async () => {
      const created = await createCard(
        testEnv,
        mainAdminId,
        {
          business_name: "All Disabled Email AIO",
          qr_type: "all_in_one",
          links: [{ platform: "email", destination_url: "disabled@aio.com", label: "Email", is_enabled: false }],
        },
        { business_name: "All Disabled Email AIO", qr_type: "all_in_one" }
      );
      expect(created.success).toBe(true);
      if (!created.success) return;

      const res = await worker.fetch(
        new Request(`http://localhost:8787/r/${created.card.public_token}`, { redirect: "manual" }),
        testEnv,
        { waitUntil: () => {}, passThroughOnException: () => {} } as any
      );

      expect(res.status).toBe(404);
      const html = await res.text();
      expect(html).toContain("Destinations are not currently available");
    });
  });
});
