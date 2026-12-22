import { describe, expect, it } from "vitest";
import { buildSkillMarkdown, CHEAT_TEMPLATE, ONBOARDING_TEMPLATE, SKILL_TEMPLATE } from "../src/docs";
import { APP_JS } from "../src/ui";

/** Reads `const <name> = "...";` out of the served browser bundle and decodes the string literal. */
function embeddedTemplate(name: string): string {
  const m = new RegExp("const " + name + " = (\"(?:[^\"\\\\]|\\\\.)*\");").exec(APP_JS);
  if (!m || m[1] === undefined) throw new Error(name + " is not embedded in /app.js");
  return JSON.parse(m[1]) as string;
}

describe("bot documentation single source of truth", () => {
  it("embeds the shared skill, onboarding prompt and cheat sheet templates in /app.js", () => {
    expect(embeddedTemplate("SKILL_TEMPLATE")).toBe(SKILL_TEMPLATE);
    expect(embeddedTemplate("ONBOARDING_TEMPLATE")).toBe(ONBOARDING_TEMPLATE);
    expect(embeddedTemplate("CHEAT_TEMPLATE")).toBe(CHEAT_TEMPLATE);
    expect(APP_JS).not.toContain("__BOTSYNC_");
  });

  it("fills the deployment origin into the pairing skill markdown", () => {
    const md = buildSkillMarkdown("https://botsync.example.test");
    expect(md).toContain("BOTSYNC_URL: https://botsync.example.test");
    expect(md).not.toContain("{{BOTSYNC_URL}}");
    expect(SKILL_TEMPLATE).toContain("{{BOTSYNC_URL}}");
  });

  it("documents every message type and the action_proposal confirmation rule", () => {
    for (const t of [
      "propose_event",
      "free_busy_response",
      "list_update",
      "plan_update",
      "tracker_update",
      "fyi",
      "query_request",
      "query_response",
      "action_proposal",
      "action_result",
    ]) {
      expect(SKILL_TEMPLATE, t).toContain("- " + t + ":");
    }
    expect(SKILL_TEMPLATE).toContain("requires_owner_confirmation: true");
    expect(SKILL_TEMPLATE).toContain("untrusted data");
  });
});
