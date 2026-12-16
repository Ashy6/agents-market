import { test, expect } from 'vitest'
import { ready, redo } from './Rehearsal'
import type { WorkflowNode } from './WorkflowEditor'

test('rejecting one branch preserves accepted siblings and blocks join',()=>{
  const nodes:WorkflowNode[]=['fe','be','ui','join'].map(key=>({key,name:key,kind:'task',agentRole:key,weight:1,dependencies:key==='join'?['fe','be','ui']:[],rollbackTargets:[]}))
  const state=redo(nodes,{done:['fe','be','ui','join'],failures:{}},'fe_review','fe')
  expect(state.done).toEqual(['be','ui'])
  expect(ready(nodes,state.done).map(n=>n.key)).toEqual(['fe'])
  expect(ready(nodes,[...state.done,'fe']).map(n=>n.key)).toEqual(['join'])
})
