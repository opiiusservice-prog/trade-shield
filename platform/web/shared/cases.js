// Review cases. One case is opened for each potential match (party + listed record).
// The software never decides a case by itself. Every decision is a person's, with a recorded reason.
import { can } from "./permissions.js";

export const STATUS = {
  new: "New alert",
  under_review: "Under review",
  awaiting_info: "Awaiting information",
  escalated: "Escalated",
  false_positive: "False positive",
  confirmed_match: "Confirmed match",
  closed: "Closed",
};
export const OPEN = new Set(["new", "under_review", "awaiting_info", "escalated"]);
export const FP_REASONS = ["Different date of birth", "Different country or address", "Different identifier (IMO, registration, tax number)",
  "Different type of party (company vs individual vs vessel)", "Different business or industry", "Only a common word matches", "Other (explain in notes)"];

// to-status -> { perm, from, needs } ; needs: note = minimum note length, reason = FP reason, evidence = evidence reference, ack = confirmation tick
const RULES = {
  under_review: { perm: "case.work", from: ["new", "awaiting_info", "escalated"], needs: {} },
  awaiting_info: { perm: "case.work", from: ["new", "under_review", "escalated"], needs: { note: 5 } },
  escalated: { perm: "case.work", from: ["new", "under_review", "awaiting_info"], needs: { note: 5 } },
  false_positive: { perm: "case.decide", from: ["new", "under_review", "awaiting_info", "escalated"], needs: { note: 10, reason: true } },
  confirmed_match: { perm: "case.confirm", from: ["under_review", "awaiting_info", "escalated"], needs: { note: 20, evidence: true, ack: true } },
  closed: { perm: "case.decide", from: ["new", "under_review", "awaiting_info", "escalated", "false_positive", "confirmed_match"], needs: { note: 10 } },
  reopen: { perm: "case.reopen", from: ["false_positive", "confirmed_match", "closed"], needs: { note: 5 } },
};

export function allowedTransitions(c, role) {
  return Object.entries(RULES).filter(([to, r]) => r.from.includes(c.status) && can(role, r.perm)).map(([to]) => to);
}

/** Validate a status change. Returns a list of problems (empty = allowed). */
export function checkTransition(c, to, role, input = {}) {
  const r = RULES[to];
  if (!r) return ["Unknown action."];
  const probs = [];
  if (!can(role, r.perm)) probs.push("Your role does not allow this action.");
  if (!r.from.includes(c.status)) probs.push(`A case that is “${STATUS[c.status]}” cannot move to “${to === "reopen" ? "reopened" : STATUS[to]}”.`);
  const note = String(input.note || "").trim();
  if (r.needs.note && note.length < r.needs.note) probs.push(`Write a note of at least ${r.needs.note} characters explaining the decision.`);
  if (r.needs.reason && !FP_REASONS.includes(input.reason)) probs.push("Choose why this is not the listed party.");
  if (r.needs.evidence && String(input.evidence || "").trim().length < 3) probs.push("Record the evidence you relied on (document, source page, reference).");
  if (r.needs.ack && input.ack !== true) probs.push("Tick the box to confirm you have authority to record a confirmed match.");
  return probs;
}

/** Apply a validated change to a case object (mutates and returns the history entry). */
export function applyTransition(c, to, actor, input = {}, now = new Date().toISOString()) {
  const probs = checkTransition(c, to, actor.role, input);
  if (probs.length) throw new Error(probs.join(" "));
  const from = c.status;
  c.status = to === "reopen" ? "under_review" : to;
  c.updatedAt = now;
  if (to === "false_positive" || to === "confirmed_match" || to === "closed") c.decision = { status: to, by: actor, at: now, note: input.note.trim(), reason: input.reason || "", evidence: input.evidence || "" };
  if (to === "reopen") c.decision = null;
  const h = { at: now, by: actor, action: to, from, to: c.status, note: String(input.note || "").trim(), reason: input.reason || "", evidence: input.evidence || "" };
  (c.history || (c.history = [])).push(h);
  return h;
}

/** Overall review position of a party, derived only from its cases and its latest screening. */
export function partyReviewState(party, cases) {
  const mine = cases.filter((c) => c.partyId === party.id);
  if (!party.lastScreening) return { key: "not_screened", label: "Not screened yet" };
  if (mine.some((c) => c.status === "confirmed_match")) return { key: "confirmed", label: "Confirmed match recorded by a reviewer" };
  if (mine.some((c) => c.status === "escalated")) return { key: "escalated", label: "Escalated" };
  if (mine.some((c) => OPEN.has(c.status))) return { key: "pending", label: "Potential match: review pending" };
  if (mine.length) return { key: "reviewed", label: "Reviewed: no open alerts" };
  return { key: "no_match", label: "No potential match found" };
}
