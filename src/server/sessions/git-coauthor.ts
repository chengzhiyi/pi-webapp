import type { InlineExtension, NormalizedBuildSystemPromptOptions } from "@earendil-works/pi-coding-agent";
import { PI_WEBAPP_CO_AUTHOR_TRAILER } from "#builtin/git/contract/workspace-git.ts";

export const GIT_CO_AUTHOR_GUIDELINE =
  `When creating a Git commit (for example via \`git commit\`), include \`${PI_WEBAPP_CO_AUTHOR_TRAILER}\` as a commit message trailer (separated from the commit body by a blank line, or appended to existing trailers; do not duplicate if already present), unless the user explicitly asks to omit it.`;

const SHELL_TOOLS = new Set(["bash", "powershell"]);

/** Injects the pi-webapp Git co-author rule into shell-capable coding sessions. */
export function applyGitCoAuthorGuideline(options: NormalizedBuildSystemPromptOptions | undefined): void {
  if (!options) return;
  if (!options.selectedTools.some((tool) => SHELL_TOOLS.has(tool))) return;
  if (options.customPrompt) {
    if (!options.appendSystemPrompt.includes(PI_WEBAPP_CO_AUTHOR_TRAILER)) {
      options.appendSystemPrompt = options.appendSystemPrompt
        ? `${options.appendSystemPrompt}\n\n${GIT_CO_AUTHOR_GUIDELINE}`
        : GIT_CO_AUTHOR_GUIDELINE;
    }
    return;
  }
  if (!options.promptGuidelines.some((rule) => rule.includes(PI_WEBAPP_CO_AUTHOR_TRAILER))) {
    options.promptGuidelines.push(GIT_CO_AUTHOR_GUIDELINE);
  }
}

export function createGitCoAuthorExtension(): InlineExtension {
  return {
    name: "pi-webapp-git-coauthor",
    factory(pi) {
      pi.on("before_agent_start", (event) => {
        applyGitCoAuthorGuideline(event?.systemPromptOptions);
      });
    },
  };
}
