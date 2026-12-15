import { INFRA_HTML } from "./infrastructure.generated";
import { page } from "./layout";

export const INFRA_PATH = "/docs/infrastructure";

// infrastructure.generated.ts comes from docs/INFRASTRUCTURE.md (npm run gen:docs, TCS-129).
export function renderInfrastructure(): string {
  return page("Tocsin for infrastructure", `<article>\n${INFRA_HTML}\n</article>`);
}
