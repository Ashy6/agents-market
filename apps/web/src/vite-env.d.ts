import 'vite/client'

declare global {
  interface ImportMetaEnv {
    readonly VITE_BACKEND_CHAT_API?: string
    readonly VITE_AUTH_MODE?: 'local' | 'oidc' | 'guest'
    readonly VITE_OIDC_ISSUER?: string
    readonly VITE_OIDC_CLIENT_ID?: string
    readonly VITE_OIDC_AUDIENCE?: string
    readonly VITE_OIDC_SCOPE?: string
  }

  interface ImportMeta {
    readonly env: ImportMetaEnv
  }
}

export {}
