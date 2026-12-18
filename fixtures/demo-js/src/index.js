import { Home } from "./pages/Home.jsx";
import { About } from "./pages/About.jsx";
import { hydrate } from "./lib/storage.js";
import { createLogger } from "./legacy/logger.cjs";

export function bootstrap(initialConfigJson, buildDate) {
  const logger = createLogger("bootstrap");
  hydrate(initialConfigJson);
  logger.info("storage hydrated");
  return { Home, About, buildDate };
}
