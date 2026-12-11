import { describe, expect, it, vi } from "vitest";
import { createEvolutionClient } from "../src/api/client";
import { ChatBridge } from "../src/bridge/bridge";
import type { ChatConfig } from "../src/types";
import { createMemoryStore } from "./helpers/memory";

const phone = "5511999998888";
const number = "5511888887777";
const input = { name: "Ana", phone, message: "Quero ajuda" };
const cfg: ChatConfig = {
  enabled: true, integration: "EVOLUTION", instance: "site", platformNumber: number,
  evolutionUrl: "https://evo.test", apiKey: "secret", projectName: "Site",
  welcome: "Olá", closeHours: 0, leaveOnClose: true, webhookToken: "secret",
  createGroup: true, groupImage: "https://site.test/logo.png",
};
const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

function setup() {
  const fetchImpl = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async () => ok({ status: "success" }));
  const client = createEvolutionClient({ baseUrl: cfg.evolutionUrl, apiKey: cfg.apiKey, fetchImpl });
  const store = createMemoryStore();
  const publish = vi.fn(async () => undefined);
  const bridge = new ChatBridge({ client, store, transport: { publish } });
  bridge.setConfig(cfg);
  return { fetchImpl, client, store, publish, bridge };
}

function reply(id: string, visitor = phone, event = "SEND_MESSAGE", fromMe = true) {
  return { event, instance: "site", data: {
    key: { id, remoteJid: `${visitor}@s.whatsapp.net`, fromMe },
    message: { conversation: "Resposta do atendimento" },
  } };
}

describe("Evolution channel", () => {
  it("creates an instance with a number and no QR", async () => {
    const { client, fetchImpl } = setup();
    await client.createInstance("site", "EVOLUTION", number);
    expect(JSON.parse(String(fetchImpl.mock.calls[0]![1].body))).toEqual({
      instanceName: "site", integration: "EVOLUTION", number, qrcode: false,
    });
  });

  it("requires a number before creating an Evolution instance", async () => {
    const { client, fetchImpl } = setup();
    await expect(client.createInstance("site", "EVOLUTION")).rejects.toThrow();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("configures a single callback URL for Evolution replies", async () => {
    const { client, fetchImpl } = setup();
    await client.setWebhook("site", "https://site.test/api/chat/webhook?token=k",
      ["MESSAGES_UPSERT", "SEND_MESSAGE"], { webhookByEvents: false });
    expect(JSON.parse(String(fetchImpl.mock.calls[0]![1].body)).webhook).toMatchObject({
      webhookByEvents: false, events: ["MESSAGES_UPSERT", "SEND_MESSAGE"],
    });
  });

  it("does not retry a resumed conversation as a new session on ingress 404", async () => {
    const { bridge, fetchImpl, store } = setup();
    await bridge.startChat(input);
    fetchImpl.mockResolvedValueOnce(new Response("not found", { status: 404 }));
    await expect(bridge.startChat(input)).rejects.toMatchObject({ code: "send_failed" });
    expect(store.sessions).toHaveLength(1);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("keeps a direct session open when the ingress endpoint fails during a followup", async () => {
    const { bridge, fetchImpl, store } = setup();
    const { session } = await bridge.startChat(input);
    fetchImpl.mockResolvedValueOnce(new Response("not found", { status: 404 }));
    await expect(bridge.sendVisitorMessage(session.realtimeToken, "Teste")).rejects.toMatchObject({ code: "send_failed" });
    expect(session.status).toBe("active");
    expect(store.messages.at(-1)?.status).toBe("failed");
  });

  it("disables existing group sessions and starts a direct conversation after migration", async () => {
    const { bridge, store, fetchImpl, publish } = setup();
    const old = await store.createSession({ code: "OLD", realtimeToken: "old-token",
      visitorName: input.name, visitorPhone: phone, groupJid: "123@g.us", mode: "group" });
    await expect(bridge.sendVisitorMessage(old.realtimeToken, "Teste")).rejects.toMatchObject({ code: "session_closed" });
    expect(old.status).toBe("closed");
    expect(publish).toHaveBeenCalledWith(old.realtimeToken, { type: "session", status: "closed" });
    const { session } = await bridge.startChat(input);
    expect(old.status).toBe("closed");
    expect(session).toMatchObject({ mode: "direct", groupJid: null });
    expect(session.id).not.toBe(old.id);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("returns fast AI replies with the initial visitor message ordered first", async () => {
    const { bridge, fetchImpl, store } = setup();
    fetchImpl.mockImplementationOnce(async () => {
      expect(store.messages[0]).toMatchObject({ direction: "visitor", status: "pending" });
      await bridge.handleWebhook(reply("fast-ai"));
      return ok({ status: "success" });
    });
    const result = await bridge.startChat(input);
    expect(result.messages.map(m => m.direction)).toEqual(["visitor", "owner"]);
    expect(result.messages[0]?.status).toBe("sent");
  });

  it("registers each message ID exactly once for stores with unique constraints", async () => {
    const { bridge, store } = setup();
    const register = store.registerSentMessageId.bind(store);
    store.registerSentMessageId = async (sessionId, id) => {
      if (await store.isEcho(sessionId, id)) throw new Error("duplicate key");
      await register(sessionId, id);
    };
    const { session } = await bridge.startChat(input);
    await bridge.sendVisitorMessage(session.realtimeToken, "Outra pergunta");
    await bridge.startChat(input);
    expect(store.messages).toHaveLength(3);
  });

  it("does not deliver SEND_MESSAGE events to legacy Baileys sessions", async () => {
    const { bridge, store, publish } = setup();
    await bridge.startChat(input);
    bridge.setConfig({ ...cfg, integration: "WHATSAPP-BAILEYS" });
    await bridge.handleWebhook(reply("outbound"));
    expect(publish).not.toHaveBeenCalled();
    expect(store.messages).toHaveLength(1);
  });

  it("passes channel and number through ensureInstance", async () => {
    const { client, fetchImpl } = setup();
    fetchImpl.mockResolvedValueOnce(new Response("missing", { status: 404 }));
    await client.ensureInstance("site", "EVOLUTION", number);
    expect(JSON.parse(String(fetchImpl.mock.calls[1]![1].body))).toMatchObject({
      integration: "EVOLUTION", number, qrcode: false,
    });
  });

  it("injects first, followup and resumed messages without any WhatsApp operations", async () => {
    const { bridge, fetchImpl, store } = setup();
    const { session } = await bridge.startChat(input);
    expect(session).toMatchObject({ mode: "direct", groupJid: null });
    await bridge.sendVisitorMessage(session.realtimeToken, "Mais uma dúvida");
    const resumed = await bridge.startChat({ ...input, message: "Voltei" });
    expect(resumed.session.id).toBe(session.id);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    const ids: string[] = [];
    for (const [i, [url, init]] of fetchImpl.mock.calls.entries()) {
      expect(url).toBe("https://evo.test/webhook/evolution");
      expect(init.method).toBe("POST");
      const body = JSON.parse(String(init.body));
      expect(body).toMatchObject({ numberId: number, pushName: "Ana", messageType: "conversation",
        key: { remoteJid: `${phone}@s.whatsapp.net`, fromMe: false },
        message: { conversation: [input.message, "Mais uma dúvida", "Voltei"][i] },
      });
      expect(await store.isEcho(session.id, body.key.id)).toBe(true);
      ids.push(body.key.id);
    }
    expect(new Set(ids).size).toBe(3);
    expect(store.messages).toHaveLength(3);
  });

  it("routes AI and human replies only to their visitor and deduplicates delivery", async () => {
    const { bridge, store, publish } = setup();
    const { session } = await bridge.startChat(input);
    const other = await bridge.startChat({ ...input, phone: "5511999996666" });
    for (const id of ["AI-1", "HUMAN-1"]) {
      expect(await bridge.handleWebhook(reply(id))).toEqual({ handled: true });
      await bridge.handleWebhook(reply(id));
    }
    expect(store.messages.filter(m => m.direction === "owner")).toHaveLength(2);
    expect(publish).toHaveBeenCalledTimes(2);
    expect(publish).toHaveBeenLastCalledWith(session.realtimeToken, expect.objectContaining({
      type: "message", message: expect.objectContaining({ direction: "owner", sessionId: session.id }),
    }));
    expect(await store.listMessages(other.session.id)).toHaveLength(1);
  });

  it("ignores visitor echoes, unrelated instances, unknown and closed sessions", async () => {
    const { bridge, store, publish } = setup();
    const { session } = await bridge.startChat(input);
    await bridge.handleWebhook(reply("echo", phone, "MESSAGES_UPSERT", false));
    await bridge.handleWebhook({ ...reply("wrong-instance"), instance: "another" });
    await bridge.handleWebhook(reply("unknown", "5511999996666"));
    await store.markStatus(session.id, "closed");
    await bridge.handleWebhook(reply("closed"));
    expect(publish).not.toHaveBeenCalled();
    expect(store.messages).toHaveLength(1);
  });

  it("does not report success when ingress returns an empty acknowledgement", async () => {
    const { bridge, fetchImpl, store } = setup();
    fetchImpl.mockResolvedValueOnce(ok({}));
    await expect(bridge.startChat(input)).rejects.toMatchObject({ code: "send_failed" });
    expect(store.sessions[0]?.status).toBe("failed");
  });
});
