import { describe, expect, it, vi } from "vitest";
import { createEvolutionClient } from "../src/api/client";
import {
  DigestChatBridge, sessionDigest,
  type ChatSessionWithoutToken, type DigestSessionStore,
} from "../src/bridge/digest";
import { createDigestChatRoutes } from "../src/next/digest-routes";
import type { ChatConfig, ChatMessage } from "../src/types";

const phone = "5511999998888";
const cfg: ChatConfig = {
  enabled: true, integration: "EVOLUTION", instance: "site",
  platformNumber: "5511888887777", evolutionUrl: "https://evo.test",
  apiKey: "secret", projectName: "Site", welcome: "Ola", closeHours: 0,
  leaveOnClose: true, webhookToken: "secret",
};
const input = { name: "Ana", phone, message: "Quero ajuda" };

function setup() {
  const sessions: (ChatSessionWithoutToken & { sessionDigest: string })[] = [];
  const messages: ChatMessage[] = [];
  const echo = new Set<string>();
  let seq = 0;
  const byId = (id: string) => sessions.find((s) => s.id === id)!;
  const pub = (s: (typeof sessions)[number] | undefined) => {
    if (!s) return null;
    const { sessionDigest: _d, ...rest } = s; void _d; return rest;
  };
  const store: DigestSessionStore = {
    async createSession(i) {
      const s = { id: `ses-${++seq}`, code: i.code, sessionDigest: i.sessionDigest,
        visitorName: i.visitorName, visitorPhone: i.visitorPhone,
        visitorContact: i.visitorContact ?? null, groupJid: i.groupJid,
        mode: i.mode ?? "group", status: "active" as const,
        createdAt: new Date().toISOString(), lastMessageAt: null,
        consentAt: i.consentAt ?? null };
      sessions.push(s); return pub(s)!;
    },
    async getSessionByDigest(d) { return pub(sessions.find((s) => s.sessionDigest === d)); },
    async getSessionByGroupJid(j) { return pub(sessions.find((s) => s.groupJid === j)); },
    async getSessionByVisitorPhone(p) {
      return pub(sessions.find((s) => s.visitorPhone === p && s.status === "active"));
    },
    async rotateSessionDigest(id, d) { byId(id).sessionDigest = d; },
    async appendMessage(i) {
      const m = { id: `msg-${++seq}`, sessionId: i.sessionId, direction: i.direction,
        body: i.body, status: i.status ?? "sent" as const,
        waMessageId: i.waMessageId ?? null, createdAt: new Date().toISOString() };
      messages.push(m); return m;
    },
    async updateMessageStatus(id, s) { messages.find((m) => m.id === id)!.status = s; },
    async listMessages(id) { return messages.filter((m) => m.sessionId === id); },
    async findMessageByWaId(id, w) {
      return messages.find((m) => m.sessionId === id && m.waMessageId === w) ?? null;
    },
    async registerSentMessageId(id, w) { echo.add(`${id}:${w}`); },
    async isEcho(id, w) { return echo.has(`${id}:${w}`); },
    async touchSession(id, at) { byId(id).lastMessageAt = at; },
    async setGroupJid(id, j) { byId(id).groupJid = j; },
    async markStatus(id, s) { byId(id).status = s; },
    async countRecentSessionsByIpHash() { return 0; },
  };
  const publish = vi.fn(async () => undefined);
  const client = createEvolutionClient({ baseUrl: cfg.evolutionUrl, apiKey: cfg.apiKey,
    fetchImpl: async () => new Response(JSON.stringify({ status: "success" }), { status: 200 }) });
  const bridge = new DigestChatBridge({ client, store, transport: { publish } });
  bridge.setConfig(cfg);
  return { bridge, store, sessions, messages, publish };
}
const reply = (id: string) => ({ event: "SEND_MESSAGE", instance: "site", data: {
  key: { id, remoteJid: `${phone}@s.whatsapp.net`, fromMe: true },
  message: { conversation: "Resposta" } } });

describe("digest port", () => {
  it("stores only sha256 digest and authenticates the presented token", async () => {
    const { bridge, sessions } = setup();
    const { session, sessionToken } = await bridge.startChat(input);
    expect(session).not.toHaveProperty("realtimeToken");
    expect(sessions[0]!.sessionDigest).toBe(await sessionDigest(sessionToken));
    expect(JSON.stringify(sessions)).not.toContain(sessionToken);
    expect((await bridge.history(sessionToken)).session?.id).toBe(session.id);
    expect((await bridge.history("wrong-token")).session).toBeNull();
    await expect(bridge.sendVisitorMessage("wrong-token", "Oi"))
      .rejects.toMatchObject({ code: "session_not_found" });
  });
  it("closed and failed sessions deny sending", async () => {
    for (const status of ["closed", "failed"] as const) {
      const { bridge, store } = setup();
      const { session, sessionToken } = await bridge.startChat(input);
      await store.markStatus(session.id, status);
      await expect(bridge.sendVisitorMessage(sessionToken, "Oi"))
        .rejects.toMatchObject({ code: "session_closed" });
    }
  });
  it("webhook publishes by sessionId and never rotates; resume rotates", async () => {
    const { bridge, publish, sessions } = setup();
    const first = await bridge.startChat(input);
    const digestBefore = sessions[0]!.sessionDigest;
    expect(await bridge.handleWebhook(reply("AI-1"))).toEqual({ handled: true });
    expect(publish).toHaveBeenCalledWith(first.session.id,
      expect.objectContaining({ type: "message" }));
    expect(JSON.stringify(publish.mock.calls)).not.toContain(first.sessionToken);
    expect(sessions[0]!.sessionDigest).toBe(digestBefore);
    expect((await bridge.history(first.sessionToken)).session).not.toBeNull();
    const resumed = await bridge.startChat({ ...input, message: "Voltei" });
    expect(resumed.session.id).toBe(first.session.id);
    expect(resumed.sessionToken).not.toBe(first.sessionToken);
    expect((await bridge.history(first.sessionToken)).session).toBeNull();
    expect((await bridge.history(resumed.sessionToken)).session?.id).toBe(first.session.id);
  });
  it("Next route returns only the newly issued token", async () => {
    const { bridge } = setup();
    const routes = createDigestChatRoutes({ bridge, getConfig: () => cfg });
    const post = (message: string) => routes.POST(new Request("https://site.test/api/chat", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Ana", phone, message }) }));
    const a = await (await post("Oi")).json();
    const b = await (await post("Voltei")).json();
    expect(a.session.realtimeToken).toBeTruthy();
    expect(b.session.realtimeToken).not.toBe(a.session.realtimeToken);
    expect((await bridge.history(a.session.realtimeToken)).session).toBeNull();
    expect((await bridge.history(b.session.realtimeToken)).session).not.toBeNull();
  });
});
