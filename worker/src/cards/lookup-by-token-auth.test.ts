/**
 * Stage 2A: Regression tests for GET /api/cards/lookup-by-token/:public_token
 *
 * Verifies that the lookup-by-token endpoint enforces the same archived-card
 * staff restriction as GET /api/cards/:id.
 *
 * Test matrix:
 *  - Staff + archived card → 403 (MUST be blocked)
 *  - Main admin + archived card → 200 (MUST be allowed)
 *  - Staff + active card (own) → 200
 *  - Staff + inactive card (own) → 200
 *  - Staff + unassigned card → 200
 *  - Staff + another staff's active card → appropriate response
 *  - Invalid / missing tokens → 400 or 404
 *  - GET /api/cards/:id staff + archived → 403 (existing behaviour, cross-check)
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { env } from "cloudflare:workers";
import type { AppEnv } from "../types";
import { createCard, changeCardStatus } from "./cards";
import { createSession, createSessionCookie } from "../auth/session";
import worker from "../index";

const testEnv = env as AppEnv;

let mainAdminId: string;
let staffAdminId: string;
let staffAdminId2: string;
let mainAdminCookie: string;
let staffCookie: string;
let staffCookie2: string;

const ctx = {
	waitUntil: () => {},
	passThroughOnException: () => {},
} as any;

beforeEach(async () => {
	mainAdminId = crypto.randomUUID();
	staffAdminId = crypto.randomUUID();
	staffAdminId2 = crypto.randomUUID();

	// Create main_admin
	await testEnv.DB.prepare(
		`INSERT INTO admins (id, username, password_hash, role)
		 VALUES (?, ?, ?, ?)`
	)
		.bind(mainAdminId, `main_${mainAdminId.slice(0, 8)}`, "hash", "main_admin")
		.run();

	// Create staff 1
	await testEnv.DB.prepare(
		`INSERT INTO admins (id, username, password_hash, role)
		 VALUES (?, ?, ?, ?)`
	)
		.bind(staffAdminId, `staff_${staffAdminId.slice(0, 8)}`, "hash", "staff")
		.run();

	// Create staff 2
	await testEnv.DB.prepare(
		`INSERT INTO admins (id, username, password_hash, role)
		 VALUES (?, ?, ?, ?)`
	)
		.bind(staffAdminId2, `staff2_${staffAdminId2.slice(0, 8)}`, "hash", "staff")
		.run();

	const mainSession = await createSession(testEnv, mainAdminId);
	mainAdminCookie = createSessionCookie(testEnv, mainSession.token);

	const staffSession = await createSession(testEnv, staffAdminId);
	staffCookie = createSessionCookie(testEnv, staffSession.token);

	const staffSession2 = await createSession(testEnv, staffAdminId2);
	staffCookie2 = createSessionCookie(testEnv, staffSession2.token);
});

afterEach(async () => {
	await testEnv.DB.prepare("DELETE FROM scan_events").run();
	await testEnv.DB.prepare("DELETE FROM audit_logs").run();
	await testEnv.DB.prepare("DELETE FROM card_links").run();
	await testEnv.DB.prepare("DELETE FROM cards").run();
	await testEnv.DB.prepare("DELETE FROM sessions").run();
	await testEnv.DB.prepare("DELETE FROM admins WHERE id IN (?, ?, ?)").bind(mainAdminId, staffAdminId, staffAdminId2).run();
});

// Helper to create, configure, and archive a card
async function createArchivedCard(creatorId: string) {
	const result = await createCard(
		testEnv,
		creatorId,
		{
			business_name: "Archived Business",
			location: "Secret Location",
			qr_type: "all_in_one",
			links: [
				{ platform: "google_reviews", destination_url: "https://g.page/r/secret-review" },
				{ platform: "instagram", destination_url: "https://instagram.com/secret-profile" },
			],
		},
		{ business_name: "Archived Business", location: "Secret Location", qr_type: "all_in_one" }
	);
	if (!result.success) throw new Error("Failed to create test card");

	// Archive via main admin
	const archResult = await changeCardStatus(testEnv, result.card.card_number, mainAdminId, "archive");
	if (!archResult.success) throw new Error("Failed to archive test card");

	return archResult.card;
}

// Helper to create an active card
async function createActiveCard(creatorId: string) {
	const result = await createCard(
		testEnv,
		creatorId,
		{
			business_name: "Active Business",
			location: "Open Location",
			qr_type: "whatsapp",
			links: [
				{ platform: "whatsapp", destination_url: "https://wa.me/1234567890" },
			],
		},
		{ business_name: "Active Business", qr_type: "whatsapp" }
	);
	if (!result.success) throw new Error("Failed to create test card");
	return result.card;
}

// Helper to create an inactive card
async function createInactiveCard(creatorId: string) {
	const result = await createCard(
		testEnv,
		creatorId,
		{
			business_name: "Inactive Business",
			qr_type: "instagram",
			links: [
				{ platform: "instagram", destination_url: "https://instagram.com/inactive" },
			],
		},
		{ business_name: "Inactive Business", qr_type: "instagram" }
	);
	if (!result.success) throw new Error("Failed to create test card");

	const deactResult = await changeCardStatus(testEnv, result.card.card_number, mainAdminId, "deactivate");
	if (!deactResult.success) throw new Error("Failed to deactivate test card");
	return deactResult.card;
}

// Helper to create an unassigned (no links, not configured) card
async function createUnassignedCard() {
	const result = await createCard(
		testEnv,
		mainAdminId,
		{
			business_name: "Unassigned Card",
			qr_type: "google_review",
		},
		{ business_name: "Unassigned Card", qr_type: "google_review" }
	);
	if (!result.success) throw new Error("Failed to create test card");
	return result.card;
}

describe("Lookup-by-Token Archived Card Authorization (Stage 2A)", () => {
	// ──── CRITICAL VULNERABILITY TEST ────
	it("SECURITY: Staff MUST NOT retrieve archived card details via lookup-by-token", async () => {
		const archivedCard = await createArchivedCard(mainAdminId);

		const request = new Request(
			`http://localhost:8787/api/cards/lookup-by-token/${archivedCard.public_token}`,
			{
				method: "GET",
				headers: { Cookie: staffCookie },
			}
		);

		const response = await worker.fetch(request, testEnv, ctx);
		expect(response.status).toBe(403);

		const json = (await response.json()) as any;
		expect(json.error).toContain("Staff members are not permitted to view archived cards");

		// Verify no customer data leaked in the response
		expect(json.data).toBeUndefined();
		expect(json.business_name).toBeUndefined();
		expect(json.links).toBeUndefined();
		expect(json.location).toBeUndefined();
	});

	// ──── CROSS-CHECK: Existing /api/cards/:id also blocks staff ────
	it("CROSS-CHECK: Staff MUST NOT retrieve archived card details via /api/cards/:id", async () => {
		const archivedCard = await createArchivedCard(mainAdminId);

		const request = new Request(
			`http://localhost:8787/api/cards/${archivedCard.card_number}`,
			{
				method: "GET",
				headers: { Cookie: staffCookie },
			}
		);

		const response = await worker.fetch(request, testEnv, ctx);
		expect(response.status).toBe(403);

		const json = (await response.json()) as any;
		expect(json.error).toContain("Staff members are not permitted to view archived cards");
	});

	// ──── MAIN ADMIN PRIVILEGES PRESERVED ────
	it("Main admin CAN retrieve archived card details via lookup-by-token", async () => {
		const archivedCard = await createArchivedCard(mainAdminId);

		const request = new Request(
			`http://localhost:8787/api/cards/lookup-by-token/${archivedCard.public_token}`,
			{
				method: "GET",
				headers: { Cookie: mainAdminCookie },
			}
		);

		const response = await worker.fetch(request, testEnv, ctx);
		expect(response.status).toBe(200);

		const json = (await response.json()) as any;
		expect(json.success).toBe(true);
		expect(json.data.status).toBe("archived");
		expect(json.data.business_name).toBe("Archived Business");
		expect(json.data.links).toHaveLength(2);
	});

	it("Main admin CAN retrieve archived card details via /api/cards/:id", async () => {
		const archivedCard = await createArchivedCard(mainAdminId);

		const request = new Request(
			`http://localhost:8787/api/cards/${archivedCard.card_number}`,
			{
				method: "GET",
				headers: { Cookie: mainAdminCookie },
			}
		);

		const response = await worker.fetch(request, testEnv, ctx);
		expect(response.status).toBe(200);

		const json = (await response.json()) as any;
		expect(json.success).toBe(true);
		expect(json.data.status).toBe("archived");
	});

	// ──── STAFF PERMITTED ACCESS: ACTIVE CARDS ────
	it("Staff CAN retrieve active card details via lookup-by-token", async () => {
		const activeCard = await createActiveCard(mainAdminId);

		const request = new Request(
			`http://localhost:8787/api/cards/lookup-by-token/${activeCard.public_token}`,
			{
				method: "GET",
				headers: { Cookie: staffCookie },
			}
		);

		const response = await worker.fetch(request, testEnv, ctx);
		expect(response.status).toBe(200);

		const json = (await response.json()) as any;
		expect(json.success).toBe(true);
		expect(json.data.status).toBe("active");
		expect(json.data.business_name).toBe("Active Business");
	});

	// ──── STAFF PERMITTED ACCESS: INACTIVE CARDS ────
	it("Staff CAN retrieve inactive card details via lookup-by-token", async () => {
		const inactiveCard = await createInactiveCard(mainAdminId);

		const request = new Request(
			`http://localhost:8787/api/cards/lookup-by-token/${inactiveCard.public_token}`,
			{
				method: "GET",
				headers: { Cookie: staffCookie },
			}
		);

		const response = await worker.fetch(request, testEnv, ctx);
		expect(response.status).toBe(200);

		const json = (await response.json()) as any;
		expect(json.success).toBe(true);
		expect(json.data.status).toBe("inactive");
	});

	// ──── STAFF PERMITTED ACCESS: UNASSIGNED CARDS ────
	it("Staff CAN retrieve unassigned (unconfigured) card details via lookup-by-token", async () => {
		const unassignedCard = await createUnassignedCard();

		const request = new Request(
			`http://localhost:8787/api/cards/lookup-by-token/${unassignedCard.public_token}`,
			{
				method: "GET",
				headers: { Cookie: staffCookie },
			}
		);

		const response = await worker.fetch(request, testEnv, ctx);
		expect(response.status).toBe(200);

		const json = (await response.json()) as any;
		expect(json.success).toBe(true);
		expect(json.data.business_name).toBe("Unassigned Card");
	});

	// ──── INVALID / MISSING TOKENS ────
	it("Returns 404 for non-existent public token", async () => {
		const request = new Request(
			`http://localhost:8787/api/cards/lookup-by-token/AbCdEfGhIjKlMnOpQrStUvWx`,
			{
				method: "GET",
				headers: { Cookie: staffCookie },
			}
		);

		const response = await worker.fetch(request, testEnv, ctx);
		expect(response.status).toBe(404);

		const json = (await response.json()) as any;
		expect(json.error).toContain("Card not found");
	});

	it("Returns 400 for invalid public token format", async () => {
		const request = new Request(
			`http://localhost:8787/api/cards/lookup-by-token/!!!invalid!!!`,
			{
				method: "GET",
				headers: { Cookie: staffCookie },
			}
		);

		const response = await worker.fetch(request, testEnv, ctx);
		expect(response.status).toBe(400);

		const json = (await response.json()) as any;
		expect(json.error).toContain("Invalid public token format");
	});

	it("Returns 401 for unauthenticated requests", async () => {
		const activeCard = await createActiveCard(mainAdminId);

		const request = new Request(
			`http://localhost:8787/api/cards/lookup-by-token/${activeCard.public_token}`,
			{
				method: "GET",
				// No Cookie header
			}
		);

		const response = await worker.fetch(request, testEnv, ctx);
		expect(response.status).toBe(401);
	});

	// ──── STAFF ARCHIVED CARD CREATED BY THAT STAFF ────
	it("SECURITY: Staff MUST NOT retrieve archived card even if they originally created it", async () => {
		// Staff creates the card, main_admin archives it
		const archivedCard = await createArchivedCard(staffAdminId);

		const request = new Request(
			`http://localhost:8787/api/cards/lookup-by-token/${archivedCard.public_token}`,
			{
				method: "GET",
				headers: { Cookie: staffCookie },
			}
		);

		const response = await worker.fetch(request, testEnv, ctx);
		expect(response.status).toBe(403);

		const json = (await response.json()) as any;
		expect(json.error).toContain("Staff members are not permitted to view archived cards");
	});

	// ──── ENDPOINT PARITY: Both endpoints return consistent responses for each role+status ────
	it("Both endpoints return consistent status codes for main_admin accessing all card states", async () => {
		const activeCard = await createActiveCard(mainAdminId);
		const inactiveCard = await createInactiveCard(mainAdminId);
		const archivedCard = await createArchivedCard(mainAdminId);

		// Main admin: all three should return 200 via both endpoints
		for (const card of [activeCard, inactiveCard, archivedCard]) {
			const byId = await worker.fetch(
				new Request(`http://localhost:8787/api/cards/${card.card_number}`, {
					method: "GET",
					headers: { Cookie: mainAdminCookie },
				}),
				testEnv,
				ctx
			);
			const byToken = await worker.fetch(
				new Request(`http://localhost:8787/api/cards/lookup-by-token/${card.public_token}`, {
					method: "GET",
					headers: { Cookie: mainAdminCookie },
				}),
				testEnv,
				ctx
			);

			expect(byId.status).toBe(200);
			expect(byToken.status).toBe(200);
		}
	});

	it("Both endpoints return consistent 403 for staff accessing archived cards", async () => {
		const archivedCard = await createArchivedCard(mainAdminId);

		const byId = await worker.fetch(
			new Request(`http://localhost:8787/api/cards/${archivedCard.card_number}`, {
				method: "GET",
				headers: { Cookie: staffCookie },
			}),
			testEnv,
			ctx
		);
		const byToken = await worker.fetch(
			new Request(`http://localhost:8787/api/cards/lookup-by-token/${archivedCard.public_token}`, {
				method: "GET",
				headers: { Cookie: staffCookie },
			}),
			testEnv,
			ctx
		);

		expect(byId.status).toBe(403);
		expect(byToken.status).toBe(403);

		const byIdJson = (await byId.json()) as any;
		const byTokenJson = (await byToken.json()) as any;

		// Both endpoints should use the same error message
		expect(byIdJson.error).toBe(byTokenJson.error);
	});
});

