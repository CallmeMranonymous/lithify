import { seenCount } from "./cycle-a.js";

const PREFIX = "item";

export function labelFor(name) {
  return `${PREFIX}:${name}#${seenCount()}`;
}
