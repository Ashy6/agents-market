import type { UIMessage } from 'ai'

export type ChatRequestBody = {
  messages: UIMessage[]
  agentId: string
}
