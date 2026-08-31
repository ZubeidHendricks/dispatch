import { z } from "zod";

/**
 * The closed finding set. Keeping this closed is what makes memos comparable
 * week over week — an open-ended "insight" field would drift in wording every
 * run and make the diff view meaningless.
 */
export const FINDING_KINDS = [
  "cruising",
  "turbulence",
  "rip_current",
  "scale",
  "consolidate",
  "fatigue",
] as const;

export const KIND_GUIDANCE: Record<(typeof FINDING_KINDS)[number], string> = {
  cruising:
    "Stable and performing: enough weekly conversions to stay out of learning, steady CPM, no action needed. Say so explicitly — 'leave this alone' is a finding.",
  turbulence:
    "In or near learning phase, or destabilised by recent changes: low volume, erratic cost, budget moved too fast. Happens on the way down as well as the way up.",
  rip_current:
    "Rising CPM and falling conversion rate together, usually alongside too many concurrent tests. The response is consolidation, never more budget.",
  scale: "Sustained efficiency with headroom. Name the specific increment, not just 'scale it'.",
  consolidate:
    "Spend fragmented across too many ad sets or duplicates competing in the same auction.",
  fatigue: "Frequency climbing while CTR or conversion rate decays on the same creative.",
};

export const citation = z.object({
  level: z.enum(["account", "campaign", "adset", "ad"]),
  entity_id: z.string().describe("The Meta entity id, or 'account' for account-level."),
  metric: z.string().describe("The metric that supports the claim, e.g. cpm, cvr, spend."),
  window: z.string().describe("The date window used, as YYYY-MM-DD/YYYY-MM-DD."),
  value: z.string().describe("The value you observed, as displayed."),
});

export const finding = z.object({
  kind: z.enum(FINDING_KINDS),
  severity: z
    .number()
    .int()
    .min(1)
    .max(3)
    .describe("1 = worth knowing, 2 = act this week, 3 = act today."),
  headline: z.string().describe("One sentence, specific, no hedging."),
  entity_ref: z.string().describe("Human-readable name of the entity this concerns."),
  citation,
});

export const findingsPayload = z.object({
  findings: z.array(finding),
});

export type Finding = z.infer<typeof finding>;
export type Citation = z.infer<typeof citation>;
