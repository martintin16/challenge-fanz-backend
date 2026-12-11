import { describe, it, expect, vi, beforeEach } from 'vitest'
import request from 'supertest'
import express from 'express'
import chatRouter, { recortarHistorial } from '../../routes/chat.js'
import anthropic from '../../lib/anthropic.js'
import { ejecutarTool } from '../../tools/index.js'

vi.mock('../../lib/anthropic.js', () => ({
  default: { messages: { create: vi.fn() } },
  ANTHROPIC_MODEL: 'modelo-de-test',
}))

vi.mock('../../tools/index.js', () => ({
  toolDefinitions: [],
  ejecutarTool: vi.fn(),
}))

vi.mock('../../lib/prompt.js', () => ({
  default: 'System prompt de test',
}))

const mockCreate = vi.mocked(anthropic.messages.create)
const mockEjecutar = vi.mocked(ejecutarTool)

const app = express()
app.use(express.json())
app.use('/', chatRouter)

function parseSseEvents(text: string) {
  return text
    .split('\n\n')
    .filter(Boolean)
    .map((chunk) => {
      const line = chunk.replace(/^data: /, '')
      try { return JSON.parse(line) } catch { return null }
    })
    .filter(Boolean)
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('POST /chat', () => {
  it('devuelve 400 si no se envían messages', async () => {
    const res = await request(app).post('/').send({})
    expect(res.status).toBe(400)
    expect(res.body).toEqual({ error: 'El campo messages es requerido.' })
  })

  it('devuelve 400 si messages no es un array', async () => {
    const res = await request(app).post('/').send({ messages: 'hola' })
    expect(res.status).toBe(400)
  })

  it('envía eventos SSE correctos en respuesta directa (end_turn)', async () => {
    mockCreate.mockResolvedValue({
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: '¡Hola! ¿En qué te puedo ayudar?' }],
    } as any)

    const res = await request(app)
      .post('/')
      .send({ messages: [{ role: 'user', content: 'Hola' }] })

    const events = parseSseEvents(res.text)
    const stepEvents = events.filter((e) => e.type === 'step')
    const responseEvent = events.find((e) => e.type === 'response')

    expect(stepEvents.length).toBeGreaterThanOrEqual(1)
    expect(responseEvent).toMatchObject({
      type: 'response',
      text: '¡Hola! ¿En qué te puedo ayudar?',
    })
  })

  it('ejecuta el tool y continúa el loop hasta end_turn', async () => {
    mockCreate
      .mockResolvedValueOnce({
        stop_reason: 'tool_use',
        content: [{ type: 'tool_use', id: 'tu_abc123', name: 'ver_eventos', input: {} }],
      } as any)
      .mockResolvedValueOnce({
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'Tenés 2 eventos activos.' }],
      } as any)

    mockEjecutar.mockResolvedValue({ eventos: [] })

    const res = await request(app)
      .post('/')
      .send({ messages: [{ role: 'user', content: '¿Cuántos eventos tengo?' }] })

    const events = parseSseEvents(res.text)

    expect(mockEjecutar).toHaveBeenCalledWith('ver_eventos', {})
    expect(events.find((e) => e.type === 'response')).toMatchObject({ text: 'Tenés 2 eventos activos.' })
  })

  it('captura la URL de fuente cuando usa buscar_documentacion', async () => {
    mockCreate
      .mockResolvedValueOnce({
        stop_reason: 'tool_use',
        content: [{ type: 'tool_use', id: 'tu_doc1', name: 'buscar_documentacion', input: { query: 'crear evento' } }],
      } as any)
      .mockResolvedValueOnce({
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'Para crear un evento...' }],
      } as any)

    mockEjecutar.mockResolvedValue({
      encontrado: true,
      resultados: [{ contenido: 'Información', url: 'https://ayuda.fanz.com.ar/crear', similitud: 0.9 }],
    })

    const res = await request(app)
      .post('/')
      .send({ messages: [{ role: 'user', content: '¿Cómo creo un evento?' }] })

    const events = parseSseEvents(res.text)
    const responseEvent = events.find((e) => e.type === 'response')

    expect(responseEvent?.source).toBe('https://ayuda.fanz.com.ar/crear')
  })

  it('corta el loop ante stop_reason inesperado (max_tokens)', async () => {
    mockCreate.mockResolvedValue({
      stop_reason: 'max_tokens',
      content: [{ type: 'text', text: 'Respuesta cortada...' }],
    } as any)

    const res = await request(app)
      .post('/')
      .send({ messages: [{ role: 'user', content: 'Hola' }] })

    expect(mockCreate).toHaveBeenCalledTimes(1)
    expect(res.status).toBe(200)
  })

  it('usa el modelo configurado por entorno', async () => {
    mockCreate.mockResolvedValue({
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: 'Hola' }],
    } as any)

    await request(app).post('/').send({ messages: [{ role: 'user', content: 'Hola' }] })

    expect(mockCreate.mock.calls[0][0]).toMatchObject({ model: 'modelo-de-test' })
  })

  it('ejecuta todas las tools pedidas en una misma respuesta', async () => {
    mockCreate
      .mockResolvedValueOnce({
        stop_reason: 'tool_use',
        content: [
          { type: 'tool_use', id: 'tu_1', name: 'ver_eventos', input: {} },
          { type: 'tool_use', id: 'tu_2', name: 'resumen_cuenta', input: {} },
        ],
      } as any)
      .mockResolvedValueOnce({
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'Listo.' }],
      } as any)

    mockEjecutar.mockResolvedValue({ eventos: [] })

    await request(app).post('/').send({ messages: [{ role: 'user', content: 'Todo' }] })

    expect(mockEjecutar).toHaveBeenCalledTimes(2)
    const segundaLlamada = mockCreate.mock.calls[1][0] as any
    const toolResults = segundaLlamada.messages.at(-1).content
    expect(toolResults.map((r: any) => r.tool_use_id)).toEqual(['tu_1', 'tu_2'])
  })

  it('informa a Claude si una tool falla en vez de cortar la conversación', async () => {
    mockCreate
      .mockResolvedValueOnce({
        stop_reason: 'tool_use',
        content: [{ type: 'tool_use', id: 'tu_x', name: 'ver_eventos', input: {} }],
      } as any)
      .mockResolvedValueOnce({
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'No pude obtener los eventos.' }],
      } as any)

    mockEjecutar.mockRejectedValue(new Error('DB caída'))

    const res = await request(app).post('/').send({ messages: [{ role: 'user', content: 'Eventos' }] })

    const toolResult = (mockCreate.mock.calls[1][0] as any).messages.at(-1).content[0]
    expect(toolResult).toMatchObject({ tool_use_id: 'tu_x', is_error: true })
    expect(parseSseEvents(res.text).find((e) => e.type === 'response')).toBeTruthy()
  })

  it('manda el texto parcial si la respuesta se corta por max_tokens', async () => {
    mockCreate.mockResolvedValue({
      stop_reason: 'max_tokens',
      content: [{ type: 'text', text: 'Respuesta cortada...' }],
    } as any)

    const res = await request(app).post('/').send({ messages: [{ role: 'user', content: 'Hola' }] })

    expect(parseSseEvents(res.text).find((e) => e.type === 'response')).toMatchObject({
      text: 'Respuesta cortada...',
    })
  })

  it('manda error si se supera el máximo de iteraciones', async () => {
    mockCreate.mockResolvedValue({
      stop_reason: 'tool_use',
      content: [{ type: 'tool_use', id: 'tu_loop', name: 'ver_eventos', input: {} }],
    } as any)
    mockEjecutar.mockResolvedValue({ eventos: [] })

    const res = await request(app).post('/').send({ messages: [{ role: 'user', content: 'Loop' }] })

    expect(mockCreate).toHaveBeenCalledTimes(8)
    expect(parseSseEvents(res.text).find((e) => e.type === 'error')).toBeTruthy()
  })

  it('envía evento de error cuando Anthropic lanza una excepción', async () => {
    mockCreate.mockRejectedValue(new Error('API unavailable'))

    const res = await request(app)
      .post('/')
      .send({ messages: [{ role: 'user', content: 'Hola' }] })

    const events = parseSseEvents(res.text)
    const errorEvent = events.find((e) => e.type === 'error')

    expect(errorEvent).toMatchObject({ type: 'error', text: 'Ocurrió un error interno. Intentá de nuevo.' })
  })
})

describe('recortarHistorial', () => {
  it('se queda con los últimos 20 mensajes y arranca en un mensaje del usuario', () => {
    const msgs = Array.from({ length: 25 }, (_, i) => ({
      role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      content: `m${i}`,
    }))
    const r = recortarHistorial(msgs)
    expect(r.length).toBeLessThanOrEqual(20)
    expect(r[0].role).toBe('user')
    expect(r.at(-1)?.content).toBe('m24')
  })
})
