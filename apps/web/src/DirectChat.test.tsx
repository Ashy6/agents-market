import {expect,it,vi} from 'vitest'
import {render,screen,waitFor,within} from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import App from './App'

it('isolates drafts, outgoing history and late replies between contacts', async()=>{
  const user=userEvent.setup()
  const contacts=['项目助理','产品经理'].map((name,i)=>({name,id:String(i),modelId:'m',temperature:0.2,systemPrompt:'test'}))
  const sent:string[]=[]
  let finish!:()=>void
  const pending=new Promise<void>(resolve=>{finish=resolve})
  vi.stubGlobal('fetch',vi.fn(async(_url,init)=>{
    if(!init?.body)return Response.json({items:contacts})
    const body=JSON.parse(init.body)
    sent.push(JSON.stringify(body.messages))
    if(body.agentId==='0')await pending
    const chunks=[{type:'text-start',id:'t'},{type:'text-delta',id:'t',delta:'回复'+body.agentId},{type:'text-end',id:'t'}]
    return new Response(chunks.map(c=>'data: '+JSON.stringify(c)+'\n\n').join('')+'data: [DONE]\n\n',{headers:{'Content-Type':'text/event-stream'}})
  }))
  const view=render(<App/>)
  const select=async(name:string)=>user.click(await screen.findByRole('button',{name:new RegExp(name)}))
  const input=()=>screen.getByPlaceholderText(/输入消息，支持 Markdown/)
  const send=async()=>user.click(screen.getByRole('button',{name:'发送'}))
  await select('项目助理')
  await user.type(input(),'private')
  await send()
  await waitFor(()=>expect(sent).toHaveLength(1))
  await select('产品经理')
  expect(within(screen.getByRole('main')).queryByText('private')).toBeNull()
  await user.type(input(),'prd')
  await send()
  await within(screen.getByRole('main')).findByText('回复1')
  expect(sent[1]).not.toContain('private')
  await user.type(input(),'draft')
  finish()
  await waitFor(()=>expect(localStorage.getItem('agents-market-conversation-direct-v2:0')).toContain('回复0'))
  expect(within(screen.getByRole('main')).queryByText('回复0')).toBeNull()
  await select('项目助理')
  expect(input()).toHaveValue('')
  await within(screen.getByRole('main')).findByText('回复0')
  await select('产品经理')
  expect(input()).toHaveValue('draft')
  await user.click(screen.getByRole('button',{name:'新对话'}))
  view.unmount()
  render(<App/>)
  await screen.findByRole('button',{name:/项目助理/})
  await within(screen.getByRole('main')).findByText('回复0')
  await select('产品经理')
  expect(within(screen.getByRole('main')).queryByText('回复1')).toBeNull()
  vi.unstubAllGlobals()
  localStorage.clear()
})
