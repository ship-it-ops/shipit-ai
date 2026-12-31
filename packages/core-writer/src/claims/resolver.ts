import { isDeepStrictEqual } from 'node:util';
import { isConnectorSource } from '@shipit-ai/shared';
import type { PropertyClaim, ResolutionStrategy, ClaimResolutionResult } from '@shipit-ai/shared';
import { resolveClaims } from './strategies.js';

export interface ResolverOptions {
  defaultStrategy: ResolutionStrategy;
  strategyOverrides: Record<string, ResolutionStrategy>;
  decayRate?: number;
}

const DEFAULT_RESOLVER_OPTIONS: ResolverOptions = {
  defaultStrategy: 'HIGHEST_CONFIDENCE',
  strategyOverrides: {},
  decayRate: 0.01,
};

// Claims written by people (manual, verified) and agents are not connector data.
function isPersonOrAgentClaim(claim: PropertyClaim): boolean {
  return !isConnectorSource(claim.source);
}

export class ClaimResolver {
  private readonly options: ResolverOptions;

  constructor(options?: Partial<ResolverOptions>) {
    this.options = { ...DEFAULT_RESOLVER_OPTIONS, ...options };
  }

  resolve(
    existingClaims: PropertyClaim[],
    incomingClaims: PropertyClaim[],
    now?: Date,
  ): {
    mergedClaims: PropertyClaim[];
    effectiveProperties: Record<string, unknown>;
  } {
    // Merge existing + incoming claims
    const mergedClaims = this.mergeClaims(existingClaims, incomingClaims);

    // Group claims by property_key
    const claimsByProperty = new Map<string, PropertyClaim[]>();
    for (const claim of mergedClaims) {
      const existing = claimsByProperty.get(claim.property_key) ?? [];
      existing.push(claim);
      claimsByProperty.set(claim.property_key, existing);
    }

    // Resolve each property
    const effectiveProperties: Record<string, unknown> = {};
    for (const [propertyKey, claims] of claimsByProperty) {
      const strategy = this.options.strategyOverrides[propertyKey] ?? this.options.defaultStrategy;
      const result = resolveClaims(claims, strategy, this.options.decayRate, now);
      if (result) {
        effectiveProperties[propertyKey] = result.effective_value;
      }
    }

    return { mergedClaims, effectiveProperties };
  }

  resolveProperty(
    propertyKey: string,
    claims: PropertyClaim[],
    now?: Date,
  ): ClaimResolutionResult | null {
    const strategy = this.options.strategyOverrides[propertyKey] ?? this.options.defaultStrategy;
    return resolveClaims(claims, strategy, this.options.decayRate, now);
  }

  private mergeClaims(existing: PropertyClaim[], incoming: PropertyClaim[]): PropertyClaim[] {
    const merged = [...existing];

    for (const claim of incoming) {
      // Replace claim from same source+source_id+property_key, or add new
      const idx = merged.findIndex(
        (c) =>
          c.source === claim.source &&
          c.source_id === claim.source_id &&
          c.property_key === claim.property_key,
      );
      if (isPersonOrAgentClaim(claim)) {
        if (idx >= 0) merged[idx] = claim;
        else merged.push(claim);
        continue;
      }
      // A connector re-reports its claims on every sync with a fresh ingested_at, so
      // value_since records the last time the value itself changed.
      let valueSince: string;
      if (idx >= 0) {
        const previous = merged[idx];
        valueSince = isDeepStrictEqual(previous.value, claim.value)
          ? (previous.value_since ?? previous.ingested_at)
          : claim.ingested_at;
      } else {
        valueSince = knownValueSince(existing, claim) ?? claim.ingested_at;
      }
      const stamped: PropertyClaim = { ...claim, value_since: valueSince };
      if (idx >= 0) merged[idx] = stamped;
      else merged.push(stamped);
    }

    return merged;
  }
}

/**
 * When a connector claim is new to the node (another cluster or org, say, reporting a
 * node that shares one canonical id), the value may already be known from other
 * connector claims of the property. It then counts from when that value was first
 * seen, so a new reporter of the same value is not a change. Returns undefined when no
 * stored connector claim of the property holds the same value.
 */
function knownValueSince(stored: PropertyClaim[], claim: PropertyClaim): string | undefined {
  let earliest: string | undefined;
  for (const c of stored) {
    if (c.property_key !== claim.property_key || !isConnectorSource(c.source)) continue;
    if (!isDeepStrictEqual(c.value, claim.value)) continue;
    const since = c.value_since ?? c.ingested_at;
    if (earliest === undefined || Date.parse(since) < Date.parse(earliest)) earliest = since;
  }
  return earliest;
}
