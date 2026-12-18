import { labelFor } from "./cycle-b.js";

const SEEN = new Set();

export function trackName(name) {
  if (SEEN.has(name)) return `${name} (seen)`;
  SEEN.add(name);
  return labelFor(name);
}

export function seenCount() {
  return SEEN.size;
}
