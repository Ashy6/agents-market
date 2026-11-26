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
    .mockResolvedValueOnce(Response.json({ data: [{ id: 'gpt-4o-mini', owned_by: 'openai' }] }))
    .mockResolvedValueOnce(Response.json({
      choices: [{ message: { content: '网关响应' } }],
      usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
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
  expect(fetchMock.mock.calls[1][0]).toMatch(/\/v1\/chat\/completions$/)
  expect(fetchMock.mock.calls[1][1].headers.Authorization).toBe('Bearer test-key')
})
