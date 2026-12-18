import { parseConfig } from "./format.js";

const cache = {};

export function store(key, value) {
  cache[key] = value;
}

export function load(key) {
  return cache[key];
}

export function loadNamespace(namespace) {
  const out = {};
  for (const [key, value] of Object.entries(cache)) {
    if (key.startsWith(`${namespace}:`)) {
      const shortKey = key.slice(namespace.length + 1);
      out[shortKey] = value;
    }
  }
  return out;
}

export function hydrate(rawJson) {
  const parsed = parseConfig(rawJson);
  for (const [key, value] of Object.entries(parsed)) {
    store(key, value);
  }
}
