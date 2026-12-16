import {expect,it} from 'vitest'
import {staticPreview} from './NodeDetails'

it('shows static output without navigation, script or active embeds',()=>{
  const html=staticPreview('<meta http-equiv="refresh" content="0;url=https://test"><style>p{color:green}</style><script>alert(1)</script><iframe srcdoc="oops"></iframe><a href="https://test">link</a><p onclick="alert(1)">成果</p>')
  expect(html).toContain('<p>成果</p>')
  expect(html).toContain("default-src 'none'")
  expect(html).not.toMatch(/refresh|https:|script|iframe|onclick/)
})
