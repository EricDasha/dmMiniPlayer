import assert from 'node:assert'
import { parseTimedTextEvents } from '../src/web-provider/youtube/timedText'

const mk = (events: any[]) => parseTimedTextEvents({ events } as any)

// 1) 同一时间点的碎片不能互相挤成零长度
{
  const rows = mk([
    { tStartMs: 1000, dDurationMs: 2000, segs: [{ utf8: 'hello' }] },
    { tStartMs: 1000, dDurationMs: 2000, segs: [{ utf8: '\nworld' }] },
    { tStartMs: 3000, dDurationMs: 2000, segs: [{ utf8: 'next' }] },
  ])
  assert.equal(rows.length, 2, 'same-start events merge into one row')
  assert.equal(rows[0].text, 'hello world')
  assert.ok(rows[0].endTime > rows[0].startTime, 'merged row has positive length')
}

// 2) aAppend 片段并进上一句，而不是切成半句
{
  const rows = mk([
    { tStartMs: 0, dDurationMs: 1000, segs: [{ utf8: 'I was' }] },
    { tStartMs: 800, dDurationMs: 1200, aAppend: 1, segs: [{ utf8: 'thinking' }] },
    { tStartMs: 1500, dDurationMs: 1500, aAppend: 1, segs: [{ utf8: 'about it' }] },
  ])
  assert.equal(rows.length, 1)
  assert.equal(rows[0].text, 'I was thinking about it')
}

// 2b) aAppend 重发整句（而不是只发新增词）时不能出现两遍
{
  const rows = mk([
    { tStartMs: 0, dDurationMs: 1000, aAppend: 1, segs: [{ utf8: '收来的旧手机里面经常有没拔的卡' }] },
    { tStartMs: 600, dDurationMs: 1000, aAppend: 1, segs: [{ utf8: '收来的旧手机里面经常有没拔的卡' }] },
  ])
  assert.equal(rows.length, 1)
  assert.equal(rows[0].text, '收来的旧手机里面经常有没拔的卡')
}

// 2c) aAppend 逐词增长时取最后完整的一句
{
  const rows = mk([
    { tStartMs: 0, dDurationMs: 1000, aAppend: 1, segs: [{ utf8: '收来的' }] },
    { tStartMs: 500, dDurationMs: 1000, aAppend: 1, segs: [{ utf8: '收来的旧手机' }] },
    { tStartMs: 900, dDurationMs: 1000, aAppend: 1, segs: [{ utf8: '收来的旧手机里面' }] },
  ])
  assert.equal(rows.length, 1)
  assert.equal(rows[0].text, '收来的旧手机里面')
}

// 3) 乱序事件先排序
{
  const rows = mk([
    { tStartMs: 5000, dDurationMs: 1000, segs: [{ utf8: 'three' }] },
    { tStartMs: 1000, dDurationMs: 1000, segs: [{ utf8: 'one' }] },
    { tStartMs: 3000, dDurationMs: 1000, segs: [{ utf8: 'two' }] },
  ])
  assert.deepEqual(rows.map((r) => r.text), ['one', 'two', 'three'])
  for (let i = 1; i < rows.length; i++) assert.ok(rows[i].startTime >= rows[i - 1].startTime)
}

// 4) 长句盖住下一句时收口，但不收成零长度
{
  const rows = mk([
    { tStartMs: 0, dDurationMs: 5000, segs: [{ utf8: 'long' }] },
    { tStartMs: 100, dDurationMs: 1000, segs: [{ utf8: 'short' }] },
    { tStartMs: 4000, dDurationMs: 1000, segs: [{ utf8: 'after' }] },
  ])
  for (const r of rows) assert.ok(r.endTime > r.startTime, `row ${r.text} must have positive length`)
  assert.ok(rows[0].endTime <= rows[1].startTime + 0.31)
}

// 4b) 两句之间的小空档要补满（≤1.5s），大空档保持空白
{
  const rows = mk([
    { tStartMs: 0, dDurationMs: 1000, segs: [{ utf8: 'a' }] },
    { tStartMs: 2200, dDurationMs: 1000, segs: [{ utf8: 'b' }] },
    { tStartMs: 9000, dDurationMs: 1000, segs: [{ utf8: 'c' }] },
  ])
  assert.equal(rows[0].endTime, rows[1].startTime, '1.2s gap filled')
  assert.ok(rows[1].endTime < rows[2].startTime, '6.8s gap left blank')
}

// 5) 完全重复的两行去重
{
  const rows = mk([
    { tStartMs: 0, dDurationMs: 1000, segs: [{ utf8: 'same' }] },
    { tStartMs: 1200, dDurationMs: 1000, segs: [{ utf8: 'same' }] },
  ])
  assert.equal(rows.length, 1)
}

// 6) 扫描器语义：任意 30Hz 采样都不能漏行（每行都必须被某个采样点覆盖）
{
  const rows = mk(
    Array.from({ length: 200 }, (_, i) => ({
      tStartMs: i * 2000 + (i % 3 === 0 ? 0 : 50),
      dDurationMs: 1900,
      segs: [{ utf8: `line ${i}` }],
    })),
  )
  const findRowAt = (time: number) => {
    let lo = 0
    let hi = rows.length - 1
    let idx = -1
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      if (rows[mid].startTime <= time) { idx = mid; lo = mid + 1 } else { hi = mid - 1 }
    }
    for (let i = idx; i >= 0 && i > idx - 8; i--) {
      const row = rows[i]
      if (row.startTime <= time && row.endTime > time) return row
    }
    return undefined
  }
  const seen = new Set<string>()
  const end = rows[rows.length - 1].endTime
  for (let t = 0; t <= end; t += 1 / 30) {
    const row = findRowAt(t)
    if (row) seen.add(row.id)
  }
  assert.equal(seen.size, rows.length, `all ${rows.length} rows displayed, got ${seen.size}`)
}

console.log('parse + scanner tests passed')
