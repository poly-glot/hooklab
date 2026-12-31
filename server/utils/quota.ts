import { MAX_ENDPOINTS } from "../config.ts";

export function checkEndpointQuota(
  current: number,
  isAnonymous: boolean,
): { allowed: boolean; maxEndpoints: number } {
  const maxEndpoints = isAnonymous
    ? MAX_ENDPOINTS.guest
    : MAX_ENDPOINTS.registered;

  return { allowed: current < maxEndpoints, maxEndpoints };
}
