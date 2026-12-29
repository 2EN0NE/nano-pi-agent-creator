/** Requested output budget for the canonical lightweight probe, not a provider-enforced cap. */
export const PROBE_MAX_TOKENS = 5;

/**
 * The resource facts a user must see before agreeing, stated as briefly as the
 * consent dialog can afford: this text is rendered above a list of every model
 * the probe will reach, so its height competes with that list on small terminals.
 */
export const PROBE_RESOURCE_DISCLOSURE =
  `每次 ${PROBE_MAX_TOKENS} 个输出 token；宿主可能提高或省略；重试会累加；可能产生费用。`;
