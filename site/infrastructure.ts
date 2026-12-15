import { INFRA_HTML } from "./infrastructure.generated";
import { page } from "./layout";

// infrastructure.generated.ts comes from docs/INFRASTRUCTURE.md (npm run gen:docs).
export function renderInfrastructure(): string {
  return page("Tocsin for infrastructure", INFRA_HTML);
}
