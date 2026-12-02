import { describe, expect, it, vi } from "vitest";
import type { Persona } from "../src/persona/index.js";
import { createOutreachCheck } from "../src/persona/outreach.js";
import { createLogger } from "../src/logger.js";
import type { TriggerRequest } from "../src/triggers/index.js";

function fixture(options: { want?: boolean; available?: boolean; delivered?: boolean; reply?: string; answered?: boolean; admit?: (request: TriggerRequest) => boolean; onSkip?: (reason: string) => void } = {}) {
  let inbound = 0;
  const persona = { shouldOutreach: vi.fn(() => options.want ?? true), outreachPrompt: vi.fn(() => "say hi"), outreachSent: vi.fn(), save: vi.fn(async () => {}) };
  const session = {
    busy: false,
    successfulReply: undefined as string | undefined,
    runToIdle: vi.fn(async () => { session.successfulReply = options.reply ?? "hi"; if (options.answered) inbound++; }),
  };
  const check = createOutreachCheck({
    persona: persona as unknown as Persona,
    wechat: () => ({ available: options.available ?? true, replyDelivered: async () => options.delivered ?? true }),
    session: async () => session,
    inbound: () => inbound,
    ...(options.admit ? { admit: options.admit } : {}),
    ...(options.onSkip ? { onSkip: options.onSkip } : {}),
    log: createLogger(),
  });
  return { check, persona, session };
}

describe("outreach check", () => {
  it("runs one proactive chat and records it once its reply reached the owner", async () => {
    const { check, persona, session } = fixture({ answered: true });
    await check(new AbortController().signal);
    expect(session.runToIdle).toHaveBeenCalledWith("say hi", "proactive chat", expect.any(AbortSignal));
    expect(persona.outreachSent).toHaveBeenCalledWith(true);
  });

  it("does not count a chat whose reply was not delivered", async () => {
    const { check, persona } = fixture({ delivered: false });
    await check(new AbortController().signal);
    expect(persona.outreachSent).not.toHaveBeenCalled();
  });

  it("starts nothing when WeChat cannot send or the persona does not want to talk", async () => {
    for (const options of [{ available: false }, { want: false }]) {
      const { check, session } = fixture(options);
      await check(new AbortController().signal);
      expect(session.runToIdle).not.toHaveBeenCalled();
    }
  });

  it("reports unavailable and not-due checks without starting or recording a run", async () => {
    for (const [options, reason] of [[{ available: false }, "not-available"], [{ want: false }, "not-due"]] as const) {
      const admit = vi.fn(() => false);
      const onSkip = vi.fn();
      const { check, session } = fixture({ ...options, admit, onSkip });

      await check(new AbortController().signal);

      expect(onSkip).toHaveBeenCalledWith(reason);
      expect(session.runToIdle).not.toHaveBeenCalled();
      expect(admit).not.toHaveBeenCalled();
    }
  });

  it("records the chat it would have started when the source is set to record only", async () => {
    const admit = vi.fn(() => false);
    const onSkip = vi.fn();
    const { check, persona, session } = fixture({ admit, onSkip });
    await check(new AbortController().signal);
    expect(admit).toHaveBeenCalledWith({ source: "proactive chat", title: "Proactive chat", text: "say hi" });
    expect(session.runToIdle).not.toHaveBeenCalled();
    expect(persona.outreachSent).not.toHaveBeenCalled();
    expect(onSkip).not.toHaveBeenCalled();
  });
});
