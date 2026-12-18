import apiConfig from "./config.js";
import { ProgressTracker } from "../lib/events.js";

export async function getJson(path) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), apiConfig.timeoutMs);
  try {
    const response = await fetch(path, { signal: controller.signal });
    if (!response.ok) {
      throw new Error(`Request failed with status ${response.status}`);
    }
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

export async function getUsers() {
  return getJson(apiConfig.endpoints.users);
}

export async function getPostsWithProgress() {
  const tracker = new ProgressTracker(2);
  tracker.step();
  const users = await getJson(apiConfig.endpoints.users);
  tracker.step();
  return { users, done: tracker.finished };
}
