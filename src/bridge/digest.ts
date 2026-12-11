// src/bridge/digest.ts — porta aditiva sem credencial em claro (0.6.0).
//
// A porta legada (SessionStore/RealtimeTransport) continua intacta. Nesta porta o
// store recebe e guarda somente sessionDigest = sha256 hex do token; nenhuma
// leitura devolve o token. O claro nasce na criacao ou na rotacao de retomada em
// startChat e e devolvido uma unica vez nesse envelope. Webhook, modo direto e
// leituras por groupJid/telefone nunca rotacionam. Publicacao e por sessionId.

import { generateRealtimeToken } from "../api/ids";
import type { EvolutionClient } from "../api/client";
import type { ChatConfig, ChatEvent, ChatMessage, ChatSession } from "../types";
import { ChatBridge, type StartChatInput } from "./bridge";
import type { Clock, SessionStore } from "./types";

export type ChatSessionWithoutToken = Omit<ChatSession, "realtimeToken">;

export interface CreateDigestSessionInput {
  code: string;
  /** sha256 hex (64 caracteres) do token; nunca o token em claro. */
  sessionDigest: string;
  visitorName: string;
  visitorPhone: string;
  visitorContact?: string | null;
  groupJid: string | null;
  mode?: "group" | "direct";
  ipHash?: string | null;
  userAgent?: string | null;
  consentAt?: string | null;
}

export interface DigestSessionStore
  extends Omit<
    SessionStore,
    "createSession" | "getSessionByToken" | "getSessionByGroupJid" | "getSessionByVisitorPhone"
  > {
  createSession(input: CreateDigestSessionInput): Promise<ChatSessionWithoutToken>;
  getSessionByDigest(sessionDigest: string): Promise<ChatSessionWithoutToken | null>;
  getSessionByGroupJid(jid: string): Promise<ChatSessionWithoutToken | null>;
  getSessionByVisitorPhone(phone: string): Promise<ChatSessionWithoutToken | null>;
  /** Substitui atomicamente o digest; o token anterior deixa de autenticar. */
  rotateSessionDigest(sessionId: string, sessionDigest: string): Promise<void>;
}

export interface SessionIdTransport {
  publish(sessionId: string, event: ChatEvent): Promise<void>;
}

export interface DigestChatBridgeDeps {
  client: EvolutionClient;
  store: DigestSessionStore;
  transport: SessionIdTransport;
  clock?: Clock;
}

export async function sessionDigest(token: string): Promise<string> {
  const bytes = await globalThis.crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(token),
  );
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function withoutToken(session: ChatSession): ChatSessionWithoutToken {
  const { realtimeToken: _discarded, ...rest } = session;
  void _discarded;
  return rest;
}

export class DigestChatBridge {
  private readonly inner: ChatBridge;

  constructor(deps: DigestChatBridgeDeps) {
    const store = deps.store;
    // Adaptador interno para o nucleo existente. realtimeToken aqui e apenas o
    // claro transiente recem-emitido/apresentado, ou "" em leituras sem credencial;
    // ele nunca chega ao DigestSessionStore nem ao transporte (publishKey = id).
    const adapted: SessionStore = {
      appendMessage: (i) => store.appendMessage(i),
      updateMessageStatus: (i, s) => store.updateMessageStatus(i, s),
      listMessages: (i, a) => store.listMessages(i, a),
      findMessageByWaId: (i, w) => store.findMessageByWaId(i, w),
      registerSentMessageId: (i, w) => store.registerSentMessageId(i, w),
      isEcho: (i, w) => store.isEcho(i, w),
      touchSession: (i, a) => store.touchSession(i, a),
      setGroupJid: (i, g) => store.setGroupJid(i, g),
      markStatus: (i, s, r) => store.markStatus(i, s, r),
      countRecentSessionsByIpHash: (i, w) => store.countRecentSessionsByIpHash(i, w),
      async createSession(input) {
        const { realtimeToken, ...rest } = input;
        const session = await store.createSession({
          ...rest,
          sessionDigest: await sessionDigest(realtimeToken),
        });
        return { ...session, realtimeToken };
      },
      async getSessionByToken(token) {
        if (token === "") return null;
        const session = await store.getSessionByDigest(await sessionDigest(token));
        return session === null ? null : { ...session, realtimeToken: token };
      },
      async getSessionByGroupJid(jid) {
        const session = await store.getSessionByGroupJid(jid);
        return session === null ? null : { ...session, realtimeToken: "" };
      },
      async getSessionByVisitorPhone(phone) {
        const session = await store.getSessionByVisitorPhone(phone);
        return session === null ? null : { ...session, realtimeToken: "" };
      },
    };
    this.inner = new ChatBridge({
      client: deps.client,
      store: adapted,
      transport: deps.transport,
      ...(deps.clock ? { clock: deps.clock } : {}),
      publishKey: (session) => session.id,
      rotateOnResume: async (session) => {
        const token = generateRealtimeToken();
        await store.rotateSessionDigest(session.id, await sessionDigest(token));
        return token;
      },
    });
  }

  getConfig(): ChatConfig { return this.inner.getConfig(); }
  setConfig(cfg: ChatConfig): void { this.inner.setConfig(cfg); }

  async startChat(input: StartChatInput): Promise<{
    session: ChatSessionWithoutToken;
    /** Claro recem-emitido (criacao ou rotacao de retomada); nao e relido do store. */
    sessionToken: string;
    messages: ChatMessage[];
  }> {
    const { session, messages } = await this.inner.startChat(input);
    return { session: withoutToken(session), sessionToken: session.realtimeToken, messages };
  }

  sendVisitorMessage(token: string, text: string): Promise<ChatMessage> {
    return this.inner.sendVisitorMessage(token, text);
  }
  handleWebhook(payload: unknown): Promise<{ handled: boolean }> {
    return this.inner.handleWebhook(payload);
  }
  setVisitorTyping(token: string, isTyping: boolean): Promise<void> {
    return this.inner.setVisitorTyping(token, isTyping);
  }
  async history(
    token: string,
    afterIso?: string | null,
  ): Promise<{ session: ChatSessionWithoutToken | null; messages: ChatMessage[] }> {
    const { session, messages } = await this.inner.history(token, afterIso);
    return { session: session === null ? null : withoutToken(session), messages };
  }
}
