/**
 * Cross-tab coordination for Crate Boy handoffs.
 *
 * Crate Boy opens a fresh Splitboy tab per selection. When a Splitboy tab is
 * already working (processing a queue), a new handoff tab should hand its track
 * to that worker instead of starting a second, competing ~300 MB model. Tabs
 * coordinate over a BroadcastChannel:
 *
 *   1. the new tab posts a probe,
 *   2. every working tab answers "busy" with its tab id,
 *   3. the new tab forwards the track to the first busy tab,
 *   4. that worker downloads and queues it, then acks so the new tab can close.
 *
 * If no worker answers, the new tab processes the handoff itself. All messages
 * carry a target tab id so a broadcast only ever has one consumer.
 */

export interface HandoffForward {
  youtubeUrl: string;
  stemMode: "2" | "4";
  sourceKey: string;
}

export type CrateHandoffBusMessage =
  | { type: "splitboy:handoff-probe" }
  | { type: "splitboy:handoff-busy"; tabId: string }
  | { type: "splitboy:handoff"; targetTabId: string; forward: HandoffForward }
  | { type: "splitboy:handoff-ack"; targetTabId: string };

export const CRATE_HANDOFF_CHANNEL = "splitboy-crate-handoff";

/** Returns a shared channel, or null when BroadcastChannel is unavailable. */
export function createCrateHandoffChannel(): BroadcastChannel | null {
  if (typeof BroadcastChannel === "undefined") return null;
  try {
    return new BroadcastChannel(CRATE_HANDOFF_CHANNEL);
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object";
}

export function isHandoffProbe(value: unknown): value is { type: "splitboy:handoff-probe" } {
  return isRecord(value) && value.type === "splitboy:handoff-probe";
}

export function isHandoffBusy(value: unknown): value is { type: "splitboy:handoff-busy"; tabId: string } {
  return (
    isRecord(value) &&
    value.type === "splitboy:handoff-busy" &&
    typeof value.tabId === "string"
  );
}

export function isHandoffMessage(value: unknown): value is { type: "splitboy:handoff"; targetTabId: string; forward: HandoffForward } {
  const forward = isRecord(value) ? value.forward : null;
  return (
    isRecord(value) &&
    value.type === "splitboy:handoff" &&
    typeof value.targetTabId === "string" &&
    isRecord(forward) &&
    typeof forward.youtubeUrl === "string" &&
    (forward.stemMode === "2" || forward.stemMode === "4") &&
    typeof forward.sourceKey === "string"
  );
}

export function isHandoffAck(value: unknown): value is { type: "splitboy:handoff-ack"; targetTabId: string } {
  return (
    isRecord(value) &&
    value.type === "splitboy:handoff-ack" &&
    typeof value.targetTabId === "string"
  );
}
