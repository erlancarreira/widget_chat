// src/next/digest-routes.ts — rotas da porta digest (0.6.0).
// Reusa integralmente validacao, limiter e mapeamento HTTP das rotas legadas;
// a unica diferenca e a origem do token devolvido: sessionToken recem-emitido
// por DigestChatBridge.startChat (criacao/rotacao), nunca um token relido.

import type { DigestChatBridge } from "../bridge/digest";
import { createChatRoutes, type ChatRoutes, type ChatRoutesDeps } from "./chat-routes";

export interface DigestChatRoutesDeps extends Omit<ChatRoutesDeps, "bridge"> {
  bridge: Pick<DigestChatBridge, "setConfig" | "history" | "sendVisitorMessage" | "startChat">;
}

export function createDigestChatRoutes(deps: DigestChatRoutesDeps): ChatRoutes {
  const bridge = deps.bridge;
  return createChatRoutes({
    ...deps,
    bridge: {
      setConfig: (cfg) => bridge.setConfig(cfg),
      sendVisitorMessage: (token, text) => bridge.sendVisitorMessage(token, text),
      async history(token, afterIso) {
        const { session, messages } = await bridge.history(token, afterIso);
        return {
          session: session === null ? null : { ...session, realtimeToken: "" },
          messages,
        };
      },
      async startChat(input) {
        const { session, sessionToken, messages } = await bridge.startChat(input);
        return { session: { ...session, realtimeToken: sessionToken }, messages };
      },
    },
  });
}
