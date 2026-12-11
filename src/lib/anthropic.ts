import Anthropic from '@anthropic-ai/sdk'

if (!process.env.ANTHROPIC_API_KEY) {
  throw new Error('Falta la variable ANTHROPIC_API_KEY en el .env')
}

// Modelo configurable por entorno: cuando Anthropic retire un modelo,
// alcanza con cambiar ANTHROPIC_MODEL sin tocar el código.
export const ANTHROPIC_MODEL = process.env.ANTHROPIC_MODEL ?? 'claude-sonnet-5-5'

const anthropic = new Anthropic({
  apiKey: process.env.ANTHROPIC_API_KEY,
})

export default anthropic
