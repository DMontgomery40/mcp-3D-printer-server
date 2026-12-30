import type { Server } from "@modelcontextprotocol/sdk/server/index.js";

/** One unresolved design tradeoff. Headless passes can persist the same form as a project question. */
export type Decision = {
  question: string;
  options: string[];
  consequence: string;
  delivery?: "interactive" | "project";
};

export async function designDecision(request: Decision, server?: Server) {
  const question = request.question.trim();
  const choices = request.options.map(label => label.trim());
  if (new Set(choices.map(label => label.toLowerCase())).size !== choices.length)
    throw new Error("Each choice must describe a different result.");
  const form = {
    mode: "form" as const, message: question,
    requestedSchema: {
      type: "object" as const,
      properties: {
        choice: { type: "string" as const, title: "Choose one", enum: choices },
        text: { type: "string" as const, title: "Or write your own answer", maxLength: 2000,
          description: "Your written answer takes precedence over a selection." },
      },
    },
  };
  const modes = server?.getClientCapabilities()?.elicitation;
  const canAsk = modes && ("form" in modes || Object.keys(modes).length === 0);
  const deferred = {
    status: "needs_input", ask: { question, options: choices },
    elicitation: { method: "elicitation/create", params: form },
    next: "Return needs_closeup and copy ask unchanged. Wait for an answer. Do not choose on the person's behalf.",
  };
  if (request.delivery === "project" || !server || !canAsk) return deferred;
  // Respect cancellation and decline. A transport error must not invent a preference.
  const answer = await server.elicitInput(form);
  if (answer.action !== "accept") return { status: answer.action, next: "No preference was given." };
  const text = typeof answer.content?.text === "string" ? answer.content.text.trim() : "";
  const selected = choices.find(label => label === answer.content?.choice);
  if (text.length > 2000) throw new Error("Answer is too long.");
  if (!text && !selected) return deferred;
  return { status: "answered", question, answer: text || selected, source: text ? "written" : "selection" };
}
