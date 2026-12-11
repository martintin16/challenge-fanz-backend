import { Router, Request, Response } from "express";
import type Anthropic from "@anthropic-ai/sdk";
import anthropic, { ANTHROPIC_MODEL } from "../lib/anthropic.js";
import SYSTEM_PROMPT from "../lib/prompt.js";
import { toolDefinitions, ejecutarTool } from "../tools/index.js";
import type { ChatMessage, ChatRequestBody, StreamEvent } from "../types/chat.js";
import type { ToolName, ToolInput } from "../types/tools.js";

const router = Router();

const TOOL_LABELS: Record<ToolName, string> = {
  buscar_documentacion: "🔍 Buscando en documentación...",
  ver_eventos: "⚙️  Obteniendo eventos...",
  ver_ventas_evento: "⚙️  Cargando ventas del evento...",
  actualizar_precio_evento: "⚙️  Actualizando precio...",
  resumen_cuenta: "⚙️  Calculando resumen de cuenta...",
};

const MAX_HISTORY = 20;
const MAX_ITERACIONES = 8;
const ERROR_INTERNO = "Ocurrió un error interno. Intentá de nuevo.";

/**
 * Recorta el historial a los últimos MAX_HISTORY mensajes y se asegura
 * de que arranque con un mensaje del usuario (requisito de la API).
 */
export function recortarHistorial(messages: ChatMessage[]): ChatMessage[] {
  const recortado = messages.slice(-MAX_HISTORY);
  const primerUser = recortado.findIndex((m) => m.role === "user");
  return primerUser === -1 ? [] : recortado.slice(primerUser);
}

function extraerTexto(content: Anthropic.ContentBlock[]): string {
  return content
    .filter((b): b is Anthropic.TextBlock => b.type === "text")
    .map((b) => b.text)
    .join("");
}

router.post(
  "/",
  async (req: Request<object, object, ChatRequestBody>, res: Response) => {
    const { messages } = req.body;

    if (!messages || !Array.isArray(messages)) {
      res.status(400).json({ error: "El campo messages es requerido." });
      return;
    }

    const historial = recortarHistorial(messages);
    if (historial.length === 0) {
      res.status(400).json({ error: "El campo messages es requerido." });
      return;
    }

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");

    const send = (data: StreamEvent): void => {
      res.write(`data: ${JSON.stringify(data)}\n\n`);
    };

    try {
      // ── Agentic loop ─────────────────────────────────────
      // Claude corre hasta que llega a 'end_turn'.
      // En cada iteración puede pedir una o varias tools, recibe los
      // resultados y decide si pide otras o ya responde.

      let conversacion: Anthropic.MessageParam[] = historial;
      let sourceUrl: string | undefined;
      let respondido = false;

      for (let i = 0; i < MAX_ITERACIONES; i++) {
        send({ type: "step", text: "🤔 Pensando..." });

        const response = await anthropic.messages.create({
          model: ANTHROPIC_MODEL,
          max_tokens: 2048,
          system: SYSTEM_PROMPT,
          tools: toolDefinitions,
          messages: conversacion,
        });

        if (response.stop_reason === "tool_use") {
          const toolCalls = response.content.filter(
            (b): b is Anthropic.ToolUseBlock => b.type === "tool_use",
          );

          if (toolCalls.length === 0) break;

          // Claude puede pedir varias tools en la misma respuesta:
          // cada tool_use necesita su tool_result en el próximo mensaje.
          const toolResults: Anthropic.ToolResultBlockParam[] =
            await Promise.all(
              toolCalls.map(async (toolCall) => {
                const toolName = toolCall.name as ToolName;
                send({
                  type: "step",
                  text:
                    TOOL_LABELS[toolName] ??
                    `⚙️  Ejecutando ${toolCall.name}...`,
                });

                try {
                  const resultado = await ejecutarTool(
                    toolName,
                    toolCall.input as ToolInput,
                  );

                  if (
                    !sourceUrl &&
                    toolName === "buscar_documentacion" &&
                    "resultados" in resultado &&
                    resultado.resultados?.[0]?.url
                  ) {
                    sourceUrl = resultado.resultados[0].url;
                  }

                  return {
                    type: "tool_result" as const,
                    tool_use_id: toolCall.id,
                    content: JSON.stringify(resultado),
                  };
                } catch (err) {
                  // Si una tool falla, se lo informamos a Claude en vez de
                  // cortar toda la conversación.
                  console.error(`Error ejecutando ${toolCall.name}:`, err);
                  return {
                    type: "tool_result" as const,
                    tool_use_id: toolCall.id,
                    content: JSON.stringify({
                      error: "No se pudo ejecutar la herramienta.",
                    }),
                    is_error: true,
                  };
                }
              }),
            );

          conversacion = [
            ...conversacion,
            { role: "assistant", content: response.content },
            { role: "user", content: toolResults },
          ];
          continue;
        }

        // end_turn, max_tokens, stop_sequence, etc.: mandamos lo que haya.
        const texto = extraerTexto(response.content);
        if (texto) {
          send({ type: "step", text: "✅ Listo, armando respuesta..." });
          send({ type: "response", text: texto, source: sourceUrl });
          respondido = true;
        }
        break;
      }

      if (!respondido) {
        send({ type: "error", text: ERROR_INTERNO });
      }
    } catch (err) {
      console.error("Error en el agente:", err);
      send({ type: "error", text: ERROR_INTERNO });
    } finally {
      res.end();
    }
  },
);

export default router;
