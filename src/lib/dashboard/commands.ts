import type { DashboardCommand } from "./input.ts";
import type { PreviewTab } from "./view.ts";

/** Arguments for the CLI command backing each preview tab. */
export function previewArgs(tab: PreviewTab, slug: string): string[] {
  switch (tab) {
    case "logs":
      return ["logs", slug];
    case "diff":
      return ["diff", slug, "--stat"];
    case "review":
      return ["review", slug];
  }
}

/** Arguments for an action key: always an existing `dev` command + slug. */
export function actionArgs(command: DashboardCommand, slug: string): string[] {
  return [command, slug];
}
