import { fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import WorkflowEditor, { type WorkflowNode } from './WorkflowEditor'

const initial: WorkflowNode[] = [{
  key: 'start',
  name: '开始任务',
  kind: 'task',
  agentRole: 'product-manager',
  dependencies: [],
  rollbackTargets: [],
  weight: 10,
}]

afterEach(() => vi.restoreAllMocks())

function Harness() {
  const [nodes, setNodes] = useState(initial)
  return <WorkflowEditor nodes={nodes} onChange={setNodes} onReset={() => setNodes(initial)} />
}

it('adds a dependent task and can restore the template', () => {
  vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000)
  render(<Harness />)
  fireEvent.click(screen.getByRole('button', { name: '＋ 添加节点' }))
  expect(screen.getByText('2 个节点 · 依赖相同的节点自动并行')).toBeInTheDocument()
  expect(screen.getByDisplayValue('新 Agent 任务')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: '恢复软件开发模板' }))
  expect(screen.getByText('1 个节点 · 依赖相同的节点自动并行')).toBeInTheDocument()
})

it('freezes editing after a workflow starts', () => {
  render(<WorkflowEditor nodes={initial} onChange={() => undefined} onReset={() => undefined} disabled />)
  expect(screen.getByText(/工作流启动后版本已冻结/)).toBeInTheDocument()
  expect(screen.getByRole('button', { name: '＋ 添加节点' })).toBeDisabled()
})

it('persists an accessible free-canvas position after automatic layout', () => {
  const onChange = vi.fn()
  render(<WorkflowEditor nodes={initial} onChange={onChange} onReset={() => undefined} />)
  expect(screen.getByRole('button', { name: '移动节点 开始任务' })).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: '自动排列' }))
  expect(onChange).toHaveBeenCalledWith([
    expect.objectContaining({ key: 'start', position: { x: 36, y: 44 } }),
  ])
})
