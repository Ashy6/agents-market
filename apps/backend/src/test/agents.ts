export class Agent<Env = unknown, State = unknown> {
  protected env!: Env
  state!: State
  name = 'test-agent'

  setState(state: State) {
    this.state = state
  }

  broadcast(_message: string) {}
}

export async function routeAgentRequest(): Promise<Response | null> {
  return null
}
