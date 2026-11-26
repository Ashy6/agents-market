import React from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import DeveloperConsole from './DeveloperConsole'
import AuthGate from './AuthGate'
import Workspace from './Workspace'
import './index.css'

const root = createRoot(document.getElementById('root')!)
const path = window.location.pathname.replace(/\/$/, '')
root.render(
  path === '/console'
    ? <DeveloperConsole />
    : <AuthGate>{path === '/workspace' ? <Workspace /> : <App />}</AuthGate>,
)
