import { formatNow } from "../context/prompt.js";
import type { Logger } from "../logger.js";
import type { TriggerRequest } from "../triggers/index.js";
import { PROACTIVE_CHAT_SOURCE, type Persona } from "./index.js";

export interface OutreachDeps {
  persona: Persona;
  /** The WeChat channel when it is linked: whether it can send, and whether the last reply arrived. */
  wechat: () => { readonly available: boolean; replyDelivered(): Promise<boolean> } | undefined;
  /** The permanent WeChat conversation. */
  session: () => Promise<{ readonly busy: boolean; readonly successfulReply: string | undefined; runToIdle(text: string, source: string, signal: AbortSignal): Promise<void> }>;
  /** Owner WeChat messages received so far, to tell whether the owner answered during the chat. */
  inbound: () => number;
  /** False when a proactive chat is to be recorded instead of started; absent, it starts. */
  admit?: (request: TriggerRequest) => boolean;
  onSkip?: (reason: string) => void;
  log: Logger;
}

/**
 * The scheduler's outreach check: when the persona wants to talk and WeChat is idle, runs one quiet
 * proactive-chat turn and records it as sent only when its reply reached the owner.
 */
export function createOutreachCheck(deps: OutreachDeps): (signal: AbortSignal) => Promise<void> {
  const { persona } = deps;
  return async (signal) => {
    const wechat = deps.wechat();
    if (!wechat?.available) { deps.onSkip?.("not-available"); return; }
    const session = await deps.session();
    if (!wechat.available || !persona.shouldOutreach(!session.busy)) {
      deps.onSkip?.(wechat.available ? "not-due" : "not-available");
      await persona.save();
      return;
    }
    const inboundBefore = deps.inbound();
    const prompt = persona.outreachPrompt(formatNow(new Date(), Intl.DateTimeFormat().resolvedOptions().timeZone));
    if (deps.admit?.({ source: PROACTIVE_CHAT_SOURCE, title: "Proactive chat", text: prompt }) === false) {
      deps.log.info("proactive chat recorded instead of started");
      await persona.save();
      return;
    }
    deps.log.info("proactive chat started");
    await session.runToIdle(prompt, PROACTIVE_CHAT_SOURCE, signal);
    if (session.successfulReply && await wechat.replyDelivered()) { persona.outreachSent(deps.inbound() !== inboundBefore); await persona.save(); }
  };
}
