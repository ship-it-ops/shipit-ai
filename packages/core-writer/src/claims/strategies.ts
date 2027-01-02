import type { PropertyClaim, ResolutionStrategy, ClaimResolutionResult } from '@shipit-ai/shared';
import {
  computeEffectiveConfidence,
  sourceRank,
  pickManualOverride,
  resolutionCandidates,
} from '@shipit-ai/shared';

export function resolveClaims(
  claims: PropertyClaim[],
  strategy: ResolutionStrategy,
  decayRate?: number,
  now?: Date,
): ClaimResolutionResult | null {
  if (claims.length === 0) return null;
  // A person's claim beats an agent's, and an edit stands until the winning connector's
  // value changes: the strategy picks among the candidates the shared rule leaves (the
  // api-server read path applies the same rule). Every claim stays in `all_claims`.
  const candidates = resolutionCandidates(
    claims,
    strategy,
    (connectors) => resolveCandidates(connectors, strategy, decayRate, now).winning_claim,
  );
  const result = resolveCandidates(candidates, strategy, decayRate, now);
  return { ...result, all_claims: claims };
}

function resolveCandidates(
  claims: PropertyClaim[],
  strategy: ResolutionStrategy,
  decayRate?: number,
  now?: Date,
): ClaimResolutionResult {
  switch (strategy) {
    case 'MANUAL_OVERRIDE_FIRST':
      return resolveManualOverrideFirst(claims, decayRate, now);
    case 'HIGHEST_CONFIDENCE':
      return resolveHighestConfidence(claims, decayRate, now);
    case 'AUTHORITATIVE_ORDER':
      return resolveAuthoritativeOrder(claims);
    case 'LATEST_TIMESTAMP':
      return resolveLatestTimestamp(claims);
    case 'MERGE_SET':
      return resolveMergeSet(claims);
  }
}

function resolveManualOverrideFirst(
  claims: PropertyClaim[],
  decayRate?: number,
  now?: Date,
): ClaimResolutionResult {
  // A human attestation wins: `verified:<user>` outranks `manual:<user>`.
  // Deterministic tie-break (shared with the api-server read path) so two
  // equally-ranked manual claims always resolve to the same winner.
  const override = pickManualOverride(claims);
  if (override) {
    return {
      effective_value: override.value,
      winning_claim: override,
      strategy: 'MANUAL_OVERRIDE_FIRST',
      all_claims: claims,
    };
  }
  // Fall back to highest confidence
  const result = resolveHighestConfidence(claims, decayRate, now);
  return { ...result, strategy: 'MANUAL_OVERRIDE_FIRST' };
}

function resolveHighestConfidence(
  claims: PropertyClaim[],
  decayRate?: number,
  now?: Date,
): ClaimResolutionResult {
  const scored = claims.map((c) => ({
    claim: c,
    effective: computeEffectiveConfidence(c.confidence, c.ingested_at, now, decayRate),
  }));
  scored.sort((a, b) => {
    if (b.effective !== a.effective) return b.effective - a.effective;
    // Tiebreak: most recent ingestion wins
    return new Date(b.claim.ingested_at).getTime() - new Date(a.claim.ingested_at).getTime();
  });
  const winner = scored[0].claim;
  return {
    effective_value: winner.value,
    winning_claim: winner,
    strategy: 'HIGHEST_CONFIDENCE',
    all_claims: claims,
  };
}

function resolveAuthoritativeOrder(claims: PropertyClaim[]): ClaimResolutionResult {
  // Ordering comes from the shared SOURCE_PRIORITY_ORDER registry (via sourceRank)
  // so the writer and the api-server read path never disagree.
  const sorted = [...claims].sort((a, b) => sourceRank(a.source) - sourceRank(b.source));
  const winner = sorted[0];
  return {
    effective_value: winner.value,
    winning_claim: winner,
    strategy: 'AUTHORITATIVE_ORDER',
    all_claims: claims,
  };
}

function resolveLatestTimestamp(claims: PropertyClaim[]): ClaimResolutionResult {
  const sorted = [...claims].sort(
    (a, b) => new Date(b.ingested_at).getTime() - new Date(a.ingested_at).getTime(),
  );
  const winner = sorted[0];
  return {
    effective_value: winner.value,
    winning_claim: winner,
    strategy: 'LATEST_TIMESTAMP',
    all_claims: claims,
  };
}

function resolveMergeSet(claims: PropertyClaim[]): ClaimResolutionResult {
  const allValues = new Set<string>();
  for (const claim of claims) {
    if (Array.isArray(claim.value)) {
      for (const v of claim.value) {
        allValues.add(String(v));
      }
    } else {
      allValues.add(String(claim.value));
    }
  }
  const mergedValue = Array.from(allValues);
  return {
    effective_value: mergedValue,
    winning_claim: claims[0],
    strategy: 'MERGE_SET',
    all_claims: claims,
  };
}
