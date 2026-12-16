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

it('adds a standalone task and can restore the template', () => {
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

it('keeps frozen nodes inspectable without changing the graph',()=>{
  const inspect=vi.fn(), change=vi.fn()
  render(<WorkflowEditor nodes={initial} onChange={change} onReset={()=>undefined} disabled onInspect={inspect} activity={{start:'等待执行 · 0%'}}/>)
  fireEvent.click(screen.getByRole('button',{name:'查看节点 开始任务'}))
  expect(inspect).toHaveBeenCalledWith('start')
  expect(change).not.toHaveBeenCalled()
  expect(screen.getByText('等待执行 · 0%')).toBeInTheDocument()
})

it('wires independent tasks, prevents cycles, and splits a link',()=>{
  render(<Harness/>)
  const click=(name:string)=>fireEvent.click(screen.getByRole('button',{name}))
  click('＋ 添加节点')
  expect(screen.getAllByText('起点')).toHaveLength(2)
  click('从 开始任务 连线')
  click('连接到 新 Agent 任务')
  expect(screen.getByText('1 个依赖')).toBeVisible()
  click('从 新 Agent 任务 连线')
  click('连接到 开始任务')
  expect(screen.getByRole('status')).toHaveTextContent('循环依赖')
  click('开始任务 到 新 Agent 任务')
  click('断开连线')
  expect(screen.getAllByText('起点')).toHaveLength(2)
  click('从 开始任务 连线')
  click('连接到 新 Agent 任务')
  click('开始任务 到 新 Agent 任务')
  click('插入节点')
  expect(screen.getAllByText('1 个依赖')).toHaveLength(2)
  expect(screen.getAllByText('起点')).toHaveLength(1)
})
