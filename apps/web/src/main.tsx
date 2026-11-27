import React, { lazy, Suspense } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import AuthGate from './AuthGate'
import './index.css'

const DeveloperConsole = lazy(() => import('./DeveloperConsole'))
const Workspace = lazy(() => import('./Workspace'))

const root = createRoot(document.getElementById('root')!)
const path = window.location.pathname.replace(/\/$/, '')
const page = path === '/console'
  ? <DeveloperConsole />
  : <AuthGate>{path === '/workspace' ? <Workspace /> : <App />}</AuthGate>

root.render(<Suspense fallback={<div className="am-shell flex min-h-screen items-center justify-center p-6"><div className="am-card w-full max-w-sm p-6" aria-label="正在加载页面"><div className="am-skeleton h-5 w-32" /><div className="am-skeleton mt-4 h-20 w-full" /></div></div>}>{page}</Suspense>)
