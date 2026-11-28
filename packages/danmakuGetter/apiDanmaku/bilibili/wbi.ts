/**
 * Bilibili WBI 签名
 *
 * B 站从 2023 年起对部分 Web 接口（如直播 getDanmuInfo）开启了 WBI 签名校验。
 * 不带 `w_rid` 直接请求会返回 `code: -352`（风控校验失败），直播弹幕因此拿不到 token。
 *
 * @link https://github.com/SocialSisterYi/bilibili-API-collect/blob/master/docs/misc/sign/wbi.md
 */

const MIXIN_KEY_ENC_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
  33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61,
  26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36,
  20, 34, 44, 52,
]

/** 纯 JS 的 MD5（WebCrypto 不支持 MD5，只能自己实现） */
function md5(input: string): string {
  const bytes: number[] = Array.from(new TextEncoder().encode(input))
  const bitLen = bytes.length * 8

  bytes.push(0x80)
  while (bytes.length % 64 !== 56) bytes.push(0)
  const lo = bitLen >>> 0
  const hi = Math.floor(bitLen / 0x100000000)
  for (let i = 0; i < 4; i++) bytes.push((lo >>> (8 * i)) & 0xff)
  for (let i = 0; i < 4; i++) bytes.push((hi >>> (8 * i)) & 0xff)

  const S = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5,
    9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11,
    16, 23, 4, 11, 16, 23, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10,
    15, 21,
  ]
  const K = new Uint32Array(64)
  for (let i = 0; i < 64; i++) {
    K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0
  }

  let a0 = 0x67452301
  let b0 = 0xefcdab89
  let c0 = 0x98badcfe
  let d0 = 0x10325476
  const rotl = (x: number, n: number) => ((x << n) | (x >>> (32 - n))) >>> 0

  for (let offset = 0; offset < bytes.length; offset += 64) {
    const M = new Uint32Array(16)
    for (let j = 0; j < 16; j++) {
      const p = offset + j * 4
      M[j] =
        (bytes[p] |
          (bytes[p + 1] << 8) |
          (bytes[p + 2] << 16) |
          (bytes[p + 3] << 24)) >>>
        0
    }

    let A = a0,
      B = b0,
      C = c0,
      D = d0
    for (let i = 0; i < 64; i++) {
      let F: number
      let g: number
      if (i < 16) {
        F = (B & C) | (~B & D)
        g = i
      } else if (i < 32) {
        F = (D & B) | (~D & C)
        g = (5 * i + 1) % 16
      } else if (i < 48) {
        F = B ^ C ^ D
        g = (3 * i + 5) % 16
      } else {
        F = C ^ (B | ~D)
        g = (7 * i) % 16
      }
      F = (F + A + K[i] + M[g]) >>> 0
      A = D
      D = C
      C = B
      B = (B + rotl(F, S[i])) >>> 0
    }

    a0 = (a0 + A) >>> 0
    b0 = (b0 + B) >>> 0
    c0 = (c0 + C) >>> 0
    d0 = (d0 + D) >>> 0
  }

  const out: number[] = []
  for (const word of [a0, b0, c0, d0]) {
    for (let i = 0; i < 4; i++) out.push((word >>> (8 * i)) & 0xff)
  }
  return out.map((b) => b.toString(16).padStart(2, '0')).join('')
}

interface WbiKeys {
  imgKey: string
  subKey: string
  ts: number
}

let cachedKeys: WbiKeys | null = null
const WBI_KEY_TTL = 10 * 60 * 1000

async function getWbiKeys(): Promise<WbiKeys> {
  if (cachedKeys && Date.now() - cachedKeys.ts < WBI_KEY_TTL) return cachedKeys

  const res = await fetch('https://api.bilibili.com/x/web-interface/nav', {
    credentials: 'include',
  }).then((r) => r.json())

  const imgUrl: string | undefined = res?.data?.wbi_img?.img_url
  const subUrl: string | undefined = res?.data?.wbi_img?.sub_url
  if (!imgUrl || !subUrl)
    throw new Error('获取 B 站 WBI 密钥失败（nav 接口无 wbi_img）')

  const imgKey = imgUrl.split('/').pop()!.split('.')[0]
  const subKey = subUrl.split('/').pop()!.split('.')[0]
  cachedKeys = { imgKey, subKey, ts: Date.now() }
  return cachedKeys
}

function encodeValue(value: string | number): string {
  return encodeURIComponent(String(value)).replace(
    /[!'()*]/g,
    (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase(),
  )
}

/** 给参数附加 wts + w_rid，返回可直接拼到 URL 的 query string */
export async function getWbiSignedQuery(
  params: Record<string, string | number>,
): Promise<string> {
  const { imgKey, subKey } = await getWbiKeys()
  const rawKey = imgKey + subKey
  const mixinKey = MIXIN_KEY_ENC_TAB.map((i) => rawKey[i])
    .join('')
    .slice(0, 32)

  const all: Record<string, string | number> = {
    ...params,
    wts: Math.floor(Date.now() / 1000),
  }
  const query = Object.keys(all)
    .sort()
    .map((k) => `${encodeURIComponent(k)}=${encodeValue(all[k])}`)
    .join('&')

  const w_rid = md5(query + mixinKey)
  return `${query}&w_rid=${w_rid}`
}

export { md5 }
