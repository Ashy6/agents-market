import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import DeveloperConsole from './DeveloperConsole'

afterEach(() => vi.unstubAllGlobals())

it('shows sample usage without calling a model', () => {
  const fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
  render(<DeveloperConsole />)
  fireEvent.click(screen.getByRole('button', { name: '发送请求' }))
  expect(screen.getByText('80')).toBeInTheDocument()
  expect(fetchMock).not.toHaveBeenCalled()
})

it('loads models and sends a completion using the entered key', async () => {
  const fetchMock = vi.fn()
    .mockResolvedValueOnce(Response.json({ data: [{ id: 'gpt-4o-mini', owned_by: 'openai', pricing: { inputUsdPerMillion: 0.15, outputUsdPerMillion: 0.6, currency: 'USD', source: 'catalog' } }] }))
    .mockResolvedValueOnce(Response.json({
      month: '2026-11',
      usage: { requests: 1, inputTokens: 2, outputTokens: 3, totalTokens: 5, estimatedCostUsd: 0.0000021 },
      budget: { monthlyTokenLimit: 100000, monthlyCostLimitUsd: 10, hardLimit: false },
    }))
    .mockResolvedValueOnce(Response.json({ items: [{ id: 'agent-1', category: '研发与测试' }] }))
    .mockResolvedValueOnce(Response.json({
      choices: [{ message: { content: '网关响应' } }],
      usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5, estimated_cost_usd: 0.0000021 },
    }, { headers: { 'x-request-id': 'request-123' } }))
  vi.stubGlobal('fetch', fetchMock)
  render(<DeveloperConsole />)
  fireEvent.click(screen.getByRole('button', { name: '真实网关' }))
  fireEvent.change(screen.getByLabelText('网关 API Key'), { target: { value: 'test-key' } })
  fireEvent.click(screen.getByRole('button', { name: '加载模型' }))
  await screen.findByRole('option', { name: /gpt-4o-mini/ })
  fireEvent.click(screen.getByRole('button', { name: '发送请求' }))
  expect(await screen.findByText('网关响应')).toBeInTheDocument()
  expect(screen.getByText('request-123')).toBeInTheDocument()
  expect(fetchMock.mock.calls[3][0]).toMatch(/\/v1\/chat\/completions$/)
  expect(fetchMock.mock.calls[3][1].headers.Authorization).toBe('Bearer test-key')
})
