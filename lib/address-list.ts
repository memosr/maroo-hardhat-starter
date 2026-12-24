import { getAddress, type Address } from "viem";

/** What to add and remove so that an address list contains exactly `wanted`. */
export function addressListChanges(
  current: readonly Address[],
  wanted: readonly Address[],
): { add: Address[]; remove: Address[] } {
  const have = new Set(current.map((a) => getAddress(a)));
  const want = new Set(wanted.map((a) => getAddress(a)));
  return {
    add: [...want].filter((a) => !have.has(a)),
    remove: [...have].filter((a) => !want.has(a)),
  };
}
