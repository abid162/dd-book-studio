/** Mock Claude: valid tool outputs, accept ~80% / reject ~20% (MOCK_CLAUDE_ACCEPT_RATE). */
import { env } from "../env";
import type { ClaudeCall, ToolName } from "../claude";

export function mockClaude(call: ClaudeCall<ToolName>): {
  output: unknown;
  usage: { input_tokens: number; output_tokens: number; cache_read_input_tokens: number };
} {
  // test hook: lets the e2e script see which images each call got
  (globalThis as { __mockClaudeCalls?: Array<{ tool: string; labels: string[]; text: string }> }).__mockClaudeCalls?.push({
    tool: call.tool, labels: call.images.map((i) => i.label), text: call.text,
  });
  const accept = Math.random() < env().MOCK_CLAUDE_ACCEPT_RATE;
  const usage = {
    input_tokens: 600 + call.images.length * 1500,
    output_tokens: 150 + Math.floor(Math.random() * 200),
    cache_read_input_tokens: call.refs.length * 1500 + 400,
  };
  const notesMatch = /Human notes: (.*)/.exec(call.text);
  switch (call.tool) {
    case "write_generate_prompt": {
      const pose = /Pose: (.*)/.exec(call.text)?.[1] ?? "standing, facing right";
      return {
        output: {
          prompt: `${pose}; gaze direction as in image 1, arms and feet exactly as in image 1${notesMatch ? `; ${notesMatch[1]}` : ""}`,
          must_keep: /balloon/i.test(call.text) ? ["(mock) red balloon on its string above the child's raised hand, fully inside the frame"] : [],
        },
        usage,
      };
    }
    case "review_image":
      return accept
        ? { output: { verdict: "accept", problems: [] }, usage }
        : {
            output: {
              verdict: "reject",
              problems: ["(mock) gaze is turned slightly too far to the right", "(mock) left hand is cropped"],
              revised_prompt_or_fix: "(mock) Turn the head about 10% to the left so the gaze meets the bear; keep both hands fully inside the frame.",
              ...(/New composite/.test(call.images.map((i) => i.label).join(" ")) ? { send_back_to: Math.random() < 0.3 ? "generate" : "composite" } : {}),
            },
            usage,
          };
    case "write_code_notes":
      return { output: { extra_notes: Math.random() < 0.5 ? "" : "- (mock) Keep the bench slat that crosses the knees in front of the character." }, usage };
    case "qc_to_fixes": {
      const findings = call.text.split("\n").filter((l) => /^\s*\d+\./.test(l)).map((l) => l.replace(/^\s*\d+\.\s*/, ""));
      return { output: { fixes: findings.filter((f) => !/resolution|print size|dpi/i.test(f)).map((f) => `(mock fix) ${f.replace(/\.$/, "")}`) }, usage };
    }
    case "review_final": {
      if (accept) return { output: { verdict: "accept", reason: "(mock) outfit, medals and logos correct; integrates naturally" }, usage };
      return Math.random() < 0.5
        ? { output: { verdict: "pasted_on", reason: "(mock) character looks pasted on and reads too small" }, usage }
        : { output: { verdict: "defect", fix_sentence: "(mock) Spell the medal on Moo exactly as \"Moo\"", reason: "(mock) medal text misspelled" }, usage };
    }
  }
}
