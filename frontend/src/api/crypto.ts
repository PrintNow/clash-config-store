interface PublicKeyCache {
  cryptoKey: CryptoKey | null
  /** fallback 时保存 node-forge 的公钥对象 */
  jsEncrypt: any
  expiresAt: number
}

let publicKeyCache: PublicKeyCache | null = null
let jsEncryptLoadPromise: Promise<void> | null = null

declare global {
  interface Window {
    forge?: any
  }
}

async function loadForge(): Promise<void> {
  if (window.forge) return
  if (jsEncryptLoadPromise) return jsEncryptLoadPromise

  jsEncryptLoadPromise = new Promise<void>((resolve, reject) => {
    const script = document.createElement('script')
    // node-forge 浏览器构建，自行放到静态目录，例如 node_modules/node-forge/dist/forge.min.js
    script.src = '/forge.min.js'
    script.onload = () => resolve()
    script.onerror = () => reject(new Error('load forge failed'))
    document.head.appendChild(script)
  }).catch((e) => {
    // 加载失败时不缓存 rejected promise，允许后续重试
    jsEncryptLoadPromise = null
    throw e
  })

  return jsEncryptLoadPromise
}

async function importPublicKey(pem: string): Promise<CryptoKey> {
  const b64 = pem
    .replace(/-----BEGIN PUBLIC KEY-----/, '')
    .replace(/-----END PUBLIC KEY-----/, '')
    .replace(/\s+/g, '')

  const der = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))

  // 与后端保持一致：RSA-OAEP + SHA-256
  return window.crypto.subtle.importKey(
    'spki',
    der,
    { name: 'RSA-OAEP', hash: 'SHA-256' },
    false,
    ['encrypt']
  )
}

async function fetchPublicKey(): Promise<PublicKeyCache> {
  const hasSubtle = !!(window.crypto && (window.crypto as any).subtle)
  const res = await fetch('/api/auth/public-key')
  if (!res.ok) {
    throw new Error('Failed to fetch public key')
  }
  const body = await res.json()
  const { public_key, expires_at } = body.data as {
    public_key: string
    expires_at: number
  }

  if (hasSubtle) {
    try {
      const cryptoKey = await importPublicKey(public_key)
      return { cryptoKey, jsEncrypt: null, expiresAt: expires_at }
    } catch {
      // WebCrypto 导入失败（非安全上下文 / 密钥格式异常）→ 降级到 forge
    }
  }

  await loadForge()
  const forge = window.forge
  if (!forge) throw new Error('forge not loaded')
  // forge 提供 RSA-OAEP，可与 WebCrypto 的 RSA-OAEP + SHA-256 字节级兼容
  const publicKey = forge.pki.publicKeyFromPem(public_key)
  return { cryptoKey: null, jsEncrypt: publicKey, expiresAt: expires_at }
}

export async function preloadPublicKey(): Promise<void> {
  const nowSec = Math.floor(Date.now() / 1000)
  if (publicKeyCache && publicKeyCache.expiresAt > nowSec + 60) {
    return
  }
  publicKeyCache = await fetchPublicKey()
}

export async function encryptPassword(password: string): Promise<string> {
  const nowSec = Math.floor(Date.now() / 1000)
  if (!publicKeyCache || publicKeyCache.expiresAt <= nowSec + 60) {
    publicKeyCache = await fetchPublicKey()
  }
  const cache = publicKeyCache!

  if (cache.cryptoKey) {
    // 主路径：WebCrypto RSA-OAEP + SHA-256，与后端原逻辑完全一致
    const encoded = new TextEncoder().encode(password)
    const encrypted = await window.crypto.subtle.encrypt(
      { name: 'RSA-OAEP' },
      cache.cryptoKey,
      encoded
    )
    const bytes = new Uint8Array(encrypted)
    let binary = ''
    for (let i = 0; i < bytes.length; i++) {
      binary += String.fromCharCode(bytes[i])
    }
    return btoa(binary)
  }

  if (cache.jsEncrypt) {
    // Fallback 路径：node-forge，显式指定 OAEP + SHA-256 + MGF1-SHA-256
    // 与 WebCrypto 的 RSA-OAEP(SHA-256) 输出等价
    const forge = window.forge
    if (!forge) throw new Error('forge not loaded')
    // 与 TextEncoder 对齐：按 UTF-8 编码明文字节
    const data = forge.util.encodeUtf8(password)
    const encrypted = cache.jsEncrypt.encrypt(data, 'RSA-OAEP', {
      md: forge.md.sha256.create(),
      mgf1: { md: forge.md.sha256.create() }
    })
    if (!encrypted) throw new Error('RSA encrypt failed (fallback)')
    return forge.util.encode64(encrypted)
  }

  throw new Error('no encryptor available')
}