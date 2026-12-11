/*!
 * @name lai聚合源
 * @description lai 自己的聚合音乐源：多后端并行竞速 + 探活验证，取最快能播的地址。配置区可自由增删后端。
 * @version 1.0.2
 * @author lai
 */

// ==================== 配置区（改这里就行） ====================
// 每个平台的后端列表：删掉一行 = 停用那个后端；顺序不影响速度（并行竞速，探活通过的最快者胜）。
const CONFIG = {
  // 单个后端超时（毫秒）
  backendTimeout: 8000,
  // 地址探活超时（毫秒）：拿到地址先探一小段，探通才算数，防死地址抢先
  probeTimeout: 4000,
  // 是否探活（关掉则谁先回地址用谁，速度快但可能拿到死地址）
  probe: true,
  backends: {
    tx: ['vkeys', 'vkeysOld', 'qqOfficial', 'zddyr', 'gdstudio', 'haitangw'],
    wy: ['wyOfficial', 'bugpk', 'chksz', 'zddyr', 'gdstudio', 'haitangw', 'outer'],
    kg: ['haitangwResolve', 'zddyr', 'kugouOfficial', 'gdstudio'],
    kw: ['kwCross', 'zddyr', 'kuwoOfficial', 'kwAnti', 'haitangw', 'kwStream', 'kuwoCar'],
    mg: ['zddyr', 'zddyrFull', 'miguOfficial', 'gdstudio'],
  },
}

// ==================== LX 运行时 ====================
const { EVENT_NAMES, request, on, send, utils } = globalThis.lx

const QUALITYS = {
  tx: ['128k', '320k', 'flac', 'flac24bit', 'hires', 'atmos', 'atmos_plus', 'master'],
  wy: ['128k', '320k', 'flac', 'flac24bit', 'hires', 'atmos', 'master'],
  kg: ['128k', '320k', 'flac', 'flac24bit', 'hires', 'atmos', 'master'],
  kw: ['128k', '320k', 'flac', 'flac24bit', 'hires'],
  mg: ['128k', '320k', 'flac'],
}

// 音质降级链：请求的音质全后端失败时，按此顺序往下试
const DEGRADE = ['master', 'atmos_plus', 'atmos', 'hires', 'flac24bit', 'flac', '320k', '192k', '128k']

// ==================== 工具 ====================
function httpFetch(url, options) {
  options = options || {}
  return new Promise((resolve, reject) => {
    const opts = {
      method: options.method || 'GET',
      headers: options.headers || {},
      timeout: options.timeout || CONFIG.backendTimeout,
    }
    if (options.body != null) opts.body = options.body
    if (options.form != null) opts.form = options.form
    request(url, opts, (err, resp) => {
      if (err) return reject(err instanceof Error ? err : new Error(String(err)))
      if (!resp) return reject(new Error('空响应'))
      let body = resp.body
      if (typeof body === 'string') {
        try { body = JSON.parse(body) } catch (e) { /* 保持文本 */ }
      }
      resolve({ statusCode: resp.statusCode, headers: resp.headers || {}, body, raw: resp.raw })
    })
  })
}

function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(label + ' 超时')), ms)),
  ])
}

function isHttpUrl(u) {
  return typeof u === 'string' && /^https?:\/\//i.test(u)
}

// 探活：Range 取头 1KB，200/206 且不是网页/JSON 才算能播
async function probeUrl(url, intervalSec, quality) {
  if (!CONFIG.probe) return true
  try {
    const res = await withTimeout(httpFetch(url, {
      headers: { Range: 'bytes=0-1023', 'User-Agent': 'Mozilla/5.0' },
      timeout: CONFIG.probeTimeout,
    }), CONFIG.probeTimeout + 1000, '探活')
    if (res.statusCode !== 200 && res.statusCode !== 206) return false
    const ct = String(res.headers['content-type'] || res.headers['Content-Type'] || '').toLowerCase()
    if (ct.includes('text/html') || ct.includes('application/json')) return false
    // 2026-12-12：试听片段也是真文件、探活能过，但只有十来秒（酷我付费歌 mobi 回 duration:11）。
    // 按歌曲时长估文件大小：总大小明显小于时长×80kbps 的判试听、拒绝，让其他后端胜出。
    const cr = String(res.headers['content-range'] || res.headers['Content-Range'] || '')
    const total = parseInt((cr.match(/\/(\d+)\s*$/) || [])[1] || '0', 10)
    let iv = parseInt(intervalSec || '0', 10) || 0
    if (iv <= 40) { const mm = String(intervalSec || '').match(/(\d+):(\d+)/); if (mm) iv = parseInt(mm[1], 10) * 60 + parseInt(mm[2], 10) }
    if (iv > 40 && total > 0 && total < iv * 10000) return false
    // 2026-12-12：请求 flac/320k 时拒绝明显不够档位的文件（酷我免费后端只回 128k），
    // 让跨平台腿的真高清胜出；全失败时降级链会回落到 128k。
    if (iv > 40 && total > 0 && quality) {
      if ((quality === 'flac' || quality === 'flac24bit' || quality === 'hires') && total < iv * 60000) return false
      if (quality === '320k' && total < iv * 30000) return false
    }
    return true
  } catch (e) {
    return false
  }
}

function pickUrl(d, paths) {
  for (const p of paths) {
    let cur = d
    for (const k of p) {
      if (cur == null) break
      cur = cur[k]
    }
    if (isHttpUrl(cur)) return cur
  }
  return ''
}

function md5hex(str) {
  return utils.crypto.md5(str)
}

function aesEcbHex(str, key) {
  const buf = utils.buffer.from(str)
  const enc = utils.crypto.aesEncrypt(buf, 'aes-128-ecb', key, '')
  return utils.buffer.bufToString(enc, 'hex').toUpperCase()
}

// ==================== 各平台后端 ====================
// 每个后端：async (ctx) => url；ctx = { songmid, quality, musicInfo }
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36'

// ---- QQ 音乐 tx ----
const TX_VKEYS_Q = { '128k': '8', '320k': '9', flac: '10', flac24bit: '16', hires: '14', atmos: '13', atmos_plus: '12', master: '11' }
const TX_FILE = {
  '128k': ['M500', '.mp3'], '192k': ['M800', '.mp3'], '320k': ['M800', '.mp3'],
  flac: ['F000', '.flac'], flac24bit: ['RS01', '.flac'], hires: ['RS01', '.flac'],
  atmos: ['AI00', '.flac'], atmos_plus: ['AI00', '.flac'], master: ['AIM00', '.mflac'],
}
const TX_GD_BR = { '128k': '128', '192k': '320', '320k': '320', flac: '740', flac24bit: '999', hires: '999', atmos: '999', atmos_plus: '999', master: '999' }

async function txVkeys(ctx, old) {
  const q = TX_VKEYS_Q[ctx.quality]
  if (!q) throw new Error('vkeys 不支持此音质')
  const url = old
    ? 'https://api.vkeys.cn/music/tencent/song/link?mid=' + ctx.songmid + '&quality=' + q
    : 'https://api.vkeys.cn/v2/music/tencent/geturl?mid=' + ctx.songmid + '&quality=' + q
  const res = await httpFetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' } })
  const u = pickUrl(res.body, [['data', 'url'], ['url']])
  if (u) return u
  throw new Error('vkeys 无数据')
}

async function txQqOfficial(ctx) {
  const fileInfo = TX_FILE[ctx.quality]
  if (!fileInfo) throw new Error('QQ官方不支持此音质')
  const info = ctx.musicInfo || {}
  let mediaMid = info.strMediaMid || info.mediaMid || info.media_mid || ''
  const tryVkey = async (mm) => {
    const guid = String(Math.floor(Math.random() * 10000000000))
    const filename = fileInfo[0] + mm + fileInfo[1]
    const reqData = {
      req_0: {
        module: 'vkey.GetVkeyServer', method: 'CgiGetVkey',
        param: { filename: [filename], guid, songmid: [ctx.songmid], songtype: [0], uin: '0', loginflag: 0, platform: '20' },
      },
      loginUin: '0', comm: { uin: '0', format: 'json', ct: 24, cv: 0 },
    }
    const res = await httpFetch('https://u.y.qq.com/cgi-bin/musicu.fcg', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': UA, Referer: 'https://y.qq.com/' },
      body: JSON.stringify(reqData),
    })
    const d = res.body
    const purl = d && d.req_0 && d.req_0.data && d.req_0.data.midurlinfo && d.req_0.data.midurlinfo[0] && d.req_0.data.midurlinfo[0].purl
    if (purl) {
      const sip = (d.req_0.data.sip && d.req_0.data.sip[0]) || 'https://isure.stream.qqmusic.qq.com/'
      return sip + purl
    }
    return ''
  }
  if (mediaMid) {
    const u = await tryVkey(mediaMid)
    if (u) return u
  }
  // mediaMid 不对时先取歌曲详情拿真 mediaMid 再试
  const detailReq = {
    comm: { ct: 24, cv: 0 },
    songinfo: { module: 'music.pf_song_detail_svr', method: 'get_song_detail_yqq', param: { song_mid: ctx.songmid } },
  }
  const dres = await httpFetch('https://u.y.qq.com/cgi-bin/musicu.fcg', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': UA, Referer: 'https://y.qq.com/' },
    body: JSON.stringify(detailReq),
  })
  const track = dres.body && dres.body.songinfo && dres.body.songinfo.data && dres.body.songinfo.data.track_info
  const realMid = track && track.file && track.file.media_mid
  if (realMid && realMid !== mediaMid) {
    const u2 = await tryVkey(realMid)
    if (u2) return u2
  }
  throw new Error('QQ官方无数据')
}

// ---- 网易云 wy ----
const WY_LEVEL = { '128k': 'standard', '192k': 'exhigh', '320k': 'exhigh', flac: 'lossless', flac24bit: 'hires', hires: 'hires', atmos: 'sky', master: 'jymaster' }
const WY_GD_BR = { '128k': '128', '192k': '320', '320k': '320', flac: '999', flac24bit: '999', hires: '999', atmos: '999', master: '999' }

function wyEapi(url, obj) {
  const text = JSON.stringify(obj)
  const digest = md5hex('nobody' + url + 'use' + text + 'md5forencrypt')
  const data = url + '-36cd479b6b5-' + text + '-36cd479b6b5-' + digest
  return { params: aesEcbHex(data, 'e82ckenh8dichen8') }
}

async function wyOfficial(ctx) {
  const level = WY_LEVEL[ctx.quality] || 'standard'
  const eapiUrl = '/api/song/enhance/player/url/v1'
  const payload = { ids: [Number(ctx.songmid)], level, encodeType: 'flac', immerseType: 'c51' }
  const res = await httpFetch('https://interface3.music.163.com/eapi/song/enhance/player/url/v1', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; WOW64) AppleWebKit/537.36 (KHTML, like Gecko) Safari/537.36 Chrome/91.0.4472.164 NeteaseMusicDesktop/2.10.2.200154',
      Referer: 'https://music.163.com/',
      Cookie: 'os=pc; appver=; osver=; deviceId=pyncm!',
    },
    form: wyEapi(eapiUrl, payload),
  })
  const d = res.body
  const item = d && d.data && d.data[0]
  if (item && item.url && !item.freeTrialInfo) return item.url
  throw new Error(item && item.freeTrialInfo ? '网易云官方仅试听' : '网易云官方无数据')
}

async function wyBugpk(ctx) {
  const level = WY_LEVEL[ctx.quality] || 'standard'
  const res = await httpFetch('https://api.bugpk.com/api/163_music?type=json&ids=' + ctx.songmid + '&level=' + level, {
    headers: { 'User-Agent': UA, Accept: 'application/json' },
  })
  const u = pickUrl(res.body, [['data', 'url'], ['url'], ['data', 0, 'url']])
  if (u) return u
  throw new Error('bugpk 无数据')
}

async function wyChksz(ctx) {
  const level = WY_LEVEL[ctx.quality] || 'standard'
  const res = await httpFetch('https://api.chksz.top/api/163_music?id=' + ctx.songmid + '&level=' + level, {
    headers: { 'User-Agent': UA, Accept: 'application/json', Referer: 'https://cp.chksz.top/' },
  })
  const u = pickUrl(res.body, [['data', 'url'], ['url']])
  if (u) return u
  throw new Error('chksz 无数据')
}

// ---- 酷狗 kg ----
const KG_LEVEL = { '128k': 'standard', '192k': 'standard', '320k': 'exhigh', flac: 'lossless', flac24bit: 'hires', hires: 'hires', atmos: 'atmos', master: 'clear' }

async function kgHaitangwResolve(ctx) {
  const info = ctx.musicInfo || {}
  const hash = info.hash || info.songmid || ctx.songmid
  const level = KG_LEVEL[ctx.quality] || 'standard'
  const res = await httpFetch('https://musicserver.haitangw.cc/v1/music/resolve-url', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': UA },
    body: JSON.stringify({ source: 'kg', rid: hash, level }),
  })
  const u = pickUrl(res.body, [['data', 'url'], ['url']])
  if (u) return u
  throw new Error('海棠酷狗无数据')
}

async function kgOfficial(ctx) {
  const info = ctx.musicInfo || {}
  const hash = info.hash || ctx.songmid
  const res = await httpFetch('https://m.kugou.com/app/i/getSongInfo.php?cmd=playInfo&hash=' + hash, {
    headers: { 'User-Agent': UA, Accept: 'application/json' },
  })
  const u = pickUrl(res.body, [['url'], ['data', 'url']])
  if (u) return u
  throw new Error('酷狗官方无数据')
}

// ---- 酷我 kw ----
const KW_STREAM_LEVEL = { '128k': '128k', '192k': '128k', '320k': '320k', flac: 'flac', flac24bit: 'flac', hires: 'hires' }
const KW_MOBI = { '128k': ['128kmp3', 'mp3'], '192k': ['320kmp3', 'mp3'], '320k': ['320kmp3', 'mp3'], flac: ['2000kflac', 'flac'], flac24bit: ['4000kflac', 'flac'], hires: ['4000kflac', 'flac'] }

async function kwStream(ctx) {
  const level = KW_STREAM_LEVEL[ctx.quality] || '320k'
  return 'http://175.27.166.236:8928/kwstream?id=' + encodeURIComponent(ctx.songmid) + '&level=' + level + '&stream=1'
}

async function kwOfficial(ctx) {
  const pair = KW_MOBI[ctx.quality]
  if (!pair) throw new Error('酷我官方不支持此音质')
  const url = 'https://mobi.kuwo.cn/mobi.s?type=convert_url_with_sign&br=' + pair[0] + '&format=' + pair[1] + '&rid=' + ctx.songmid + '&sig=0'
  const res = await httpFetch(url, { headers: { 'User-Agent': UA } })
  const d = (res.body && res.body.data) || {}
  // 付费歌 mobi 回试听：bitrate:1 / duration:11，直接拒绝走其他后端
  if (Number(d.bitrate) === 1 || (Number(d.duration) > 0 && Number(d.duration) <= 30)) throw new Error('酷我官方试听片段')
  const u = pickUrl(res.body, [['data', 'url'], ['url']])
  if (u) return u
  throw new Error('酷我官方无数据')
}

const KW_ANTI = { '128k': ['128kmp3', 'mp3'], '192k': ['320kmp3', 'mp3'], '320k': ['320kmp3', 'mp3'], flac: ['2000kflac', 'flac'], flac24bit: ['2000kflac', 'flac'], hires: ['2000kflac', 'flac'] }
async function kwAnti(ctx) {
  const pair = KW_ANTI[ctx.quality]
  if (!pair) throw new Error('酷我 antiserver 不支持此音质')
  const url = 'https://antiserver.kuwo.cn/anti.s?format=' + pair[1] + '&rid=MUSIC_' + ctx.songmid + '&type=convert_url3&br=' + pair[0] + '&from=web'
  const res = await httpFetch(url, { headers: { 'User-Agent': UA } })
  const u = pickUrl(res.body, [['url'], ['data', 'url']])
  if (u) return u
  throw new Error('酷我 antiserver 无数据')
}

async function kwCar(ctx) {
  const pair = KW_MOBI[ctx.quality]
  if (!pair) throw new Error('酷我车机不支持此音质')
  const url = 'https://anymatch.kuwo.cn/mobi.s?type=convert_url2&br=' + pair[0] + '&format=' + pair[1] + '&rid=' + ctx.songmid + '&sig=0'
  const res = await httpFetch(url, { headers: { 'User-Agent': UA } })
  const text = typeof res.body === 'string' ? res.body : JSON.stringify(res.body || '')
  const m = text.match(/url=([^\s]+)/)
  if (m && isHttpUrl(m[1])) return m[1]
  const u = pickUrl(res.body, [['data', 'url'], ['url']])
  if (u) return u
  throw new Error('酷我车机无数据')
}

// ---- 咪咕 mg ----
const MG_LEVEL = { '128k': 'standard', '320k': 'exhigh', flac: 'lossless' }

async function mgOfficial(ctx) {
  const level = MG_LEVEL[ctx.quality] || 'standard'
  const res = await httpFetch('https://music.migu.cn/v3/api/music/audioPlayer/getPlayInfo?copyrightId=' + encodeURIComponent(ctx.songmid) + '&level=' + level, {
    headers: { 'User-Agent': UA, Accept: 'application/json', Referer: 'https://music.migu.cn/' },
  })
  const u = pickUrl(res.body, [['data', 'playUrl'], ['data', 'url'], ['url'], ['playUrl']])
  if (u) return u
  throw new Error('咪咕官方无数据')
}

// 咪咕星海腿：星海上游认 contentId（6009 开头），LX 给的是 copyrightId（6005 开头）——
// 先直试，失败则用咪咕搜索按歌名+歌手换 contentId 再试
async function mgZddyr(ctx) {
  try {
    return await zddyr(ctx, false)
  } catch (e) { /* 换 contentId */ }
  const info = ctx.musicInfo || {}
  const kw = ((info.name || '') + ' ' + (info.singer || '')).trim()
  if (!kw) throw new Error('咪咕星海: 缺歌名无法换ID')
  const searchUrl = 'https://app.c.nf.migu.cn/MIGUM2.0/v1.0/content/search_all.do?text=' + encodeURIComponent(kw) +
    '&pageNo=1&pageSize=5&searchSwitch=' + encodeURIComponent(JSON.stringify({ song: 1 }))
  const res = await httpFetch(searchUrl, { headers: { 'User-Agent': UA } })
  const list = res.body && res.body.songResultData && res.body.songResultData.result
  if (!list || !list.length) throw new Error('咪咕星海: 搜索无结果')
  let contentId = ''
  for (const item of list) {
    if (String(item.copyrightId) === String(ctx.songmid)) { contentId = item.contentId; break }
  }
  if (!contentId) contentId = list[0].contentId
  if (!contentId) throw new Error('咪咕星海: 无 contentId')
  const ctx2 = { source: 'mg', songmid: String(contentId), quality: ctx.quality, musicInfo: ctx.musicInfo }
  return zddyr(ctx2, false)
}

// ---- 通用后端 ----
// 星海后端设备令牌（其官方客户端同款协议：X-Token = base64 设备信息，5 分钟一换；
// 无令牌的请求会被上游降级，咪咕/网易云容易 404）
let zddyrDeviceId = ''
let zddyrToken = ''
let zddyrTokenTs = 0
function zddyrHeaders() {
  if (!zddyrDeviceId) zddyrDeviceId = 'lx-lai-' + Math.random().toString(36).substring(2, 8) + Date.now().toString(36).slice(-4)
  if (!zddyrToken || Date.now() - zddyrTokenTs > 5 * 60 * 1000) {
    const payload = { device_id: zddyrDeviceId, ip: '0.0.0.0', timestamp: Math.floor(Date.now() / 1000), random: Math.random().toString(36).substring(2, 12) }
    try {
      zddyrToken = utils.buffer.bufToString(utils.buffer.from(JSON.stringify(payload), 'utf-8'), 'base64')
    } catch (e) { zddyrToken = '' }
    zddyrTokenTs = Date.now()
  }
  return { 'User-Agent': UA, 'X-Token': zddyrToken, 'X-Client': 'lai-source/1.0.0 (Android)' }
}

async function zddyr(ctx, full) {
  const info = ctx.musicInfo || {}
  const sourceMap = { tx: 'qq', wy: 'netease', kg: 'kg', kw: 'kw', mg: 'migu' }
  const source = sourceMap[ctx.source]
  let url = 'https://yy.zddyr.top/lx/api/?source=' + source + '&quality=' + ctx.quality + '&songmid=' + encodeURIComponent(ctx.songmid)
  if (ctx.source === 'kg') {
    const hash = info.hash || ctx.songmid
    url += '&mainHash=' + encodeURIComponent(hash) + '&hash=' + encodeURIComponent(hash)
    if (info.albumId) url += '&albumId=' + encodeURIComponent(info.albumId)
  }
  if (full || ctx.source === 'kw') {
    url += '&name=' + encodeURIComponent(info.name || '') + '&singer=' + encodeURIComponent(info.singer || '') +
      '&interval=' + encodeURIComponent(info.interval || '') + '&albumName=' + encodeURIComponent(info.albumName || info.album || '')
  }
  const res = await httpFetch(url, { headers: zddyrHeaders() })
  const d = res.body
  if (d && d.code === 200 && isHttpUrl(d.url)) return d.url
  throw new Error('星海后端: ' + ((d && d.msg) || '无数据'))
}

async function gdstudio(ctx) {
  const sourceMap = { tx: 'tencent', wy: 'netease', kg: 'kugou', kw: 'kuwo', mg: 'migu' }
  const brMap = { tx: TX_GD_BR, wy: WY_GD_BR }
  const br = (brMap[ctx.source] && brMap[ctx.source][ctx.quality]) ||
    ({ '128k': '128', '192k': '320', '320k': '320', flac: '999', flac24bit: '999', hires: '999' })[ctx.quality] || '128'
  const id = ctx.source === 'kg' ? ((ctx.musicInfo && ctx.musicInfo.hash) || ctx.songmid) : ctx.songmid
  const res = await httpFetch('https://music-api.gdstudio.xyz/api.php?types=url&source=' + sourceMap[ctx.source] + '&id=' + encodeURIComponent(id) + '&br=' + br, {
    headers: { 'User-Agent': UA, Accept: 'application/json' },
  })
  const u = pickUrl(res.body, [['url']])
  if (u) return u
  throw new Error('GDStudio 无数据')
}

async function haitangw(ctx) {
  const id = ctx.source === 'kg' ? ((ctx.musicInfo && ctx.musicInfo.hash) || ctx.songmid) : ctx.songmid
  const builders = {
    tx: () => 'https://music.haitangw.cc/kgqq/qq.php?type=mp3&id=' + encodeURIComponent(id),
    wy: () => 'https://music.haitangw.cc/musicapi/wy.php?type=mp3&id=' + encodeURIComponent(id) + '&level=' + (ctx.quality === '128k' ? 'std' : 'exh'),
    kg: () => 'https://music.haitangw.cc/kgqq/kg.php?type=mp3&id=' + encodeURIComponent(id),
    kw: () => 'https://musicapi.haitangw.net/music/kw.php?type=mp3&id=' + encodeURIComponent(id),
    mg: () => 'https://music.haitangw.cc/musicapi/mg.php?type=mp3&id=' + encodeURIComponent(id),
  }
  return builders[ctx.source]()
}

async function wyOuter(ctx) {
  return 'https://music.163.com/song/media/outer/url?id=' + ctx.songmid + '.mp3'
}

// ==================== 后端注册表 ====================
const BACKENDS = {
  tx: {
    vkeys: (ctx) => txVkeys(ctx, false),
    vkeysOld: (ctx) => txVkeys(ctx, true),
    qqOfficial: txQqOfficial,
    zddyr: (ctx) => zddyr(ctx, false),
    gdstudio,
    haitangw,
  },
  wy: {
    wyOfficial,
    bugpk: wyBugpk,
    chksz: wyChksz,
    zddyr: (ctx) => zddyr(ctx, false),
    gdstudio,
    haitangw,
    outer: wyOuter,
  },
  kg: {
    haitangwResolve: kgHaitangwResolve,
    zddyr: (ctx) => zddyr(ctx, false),
    kugouOfficial: kgOfficial,
    gdstudio,
  },
  kw: {
    kwCross,
    zddyr: (ctx) => zddyr(ctx, true),
    kwStream,
    kwAnti,
    kuwoOfficial: kwOfficial,
    kuwoCar: kwCar,
    haitangw,
  },
  mg: {
    zddyr: mgZddyr,
    zddyrFull: (ctx) => zddyr(ctx, true),
    miguOfficial: mgOfficial,
    gdstudio,
  },
}

// ==================== 酷我跨平台腿 ====================
// 酷我免费接口 320k/flac 被会员墙挡（只回试听或 128k）；同一首歌去网易云/QQ 现搜匹配
// （歌名+歌手+时长±4秒），用那边的后端解析真 320k/flac。
function normSongName(s) {
  return String(s || '').toLowerCase().replace(/[\s\-_/()（）【】\[\]·.,，。:：'"]/g, '')
}
function parseIntervalSec(iv) {
  if (typeof iv === 'number') return iv
  const m = String(iv || '').match(/(\d+):(\d+)/)
  return m ? parseInt(m[1], 10) * 60 + parseInt(m[2], 10) : 0
}
async function kwCross(ctx) {
  const mi = ctx.musicInfo || {}
  const name = String(mi.name || '')
  const singer = String(mi.singer || '')
  if (!name) throw new Error('跨平台缺歌名')
  const kwd = singer ? name + ' ' + singer : name
  const ivSec = parseIntervalSec(mi.interval || mi.duration)
  const nName = normSongName(name)
  const nSinger = normSongName(singer)
  // 咪咕搜索（机房出口可达性最好）
  try {
    const mgUrl = 'https://app.c.nf.migu.cn/MIGUM2.0/v1.0/content/search_all.do?text=' + encodeURIComponent(kwd) +
      '&pageNo=1&pageSize=10&searchSwitch=' + encodeURIComponent(JSON.stringify({ song: 1 }))
    const mr = await httpFetch(mgUrl, { headers: { 'User-Agent': UA } })
    const mlist = (mr.body && mr.body.songResultData && mr.body.songResultData.result) || []
    for (const s of mlist) {
      if (normSongName(s.name) !== nName) continue
      const art = ((s.singers || [])[0] || {}).name || ''
      if (nSinger && normSongName(art) && normSongName(art) !== nSinger && normSongName(art).indexOf(nSinger) < 0 && nSinger.indexOf(normSongName(art)) < 0) continue
      const dur = parseIntervalSec(s.length || s.duration || '')
      if (ivSec > 0 && dur > 0 && Math.abs(dur - ivSec) > 4) continue
      if (!s.copyrightId) continue
      return await raceQuality('mg', String(s.copyrightId), ctx.quality, mi)
    }
  } catch (e) {}
  // 网易云搜索
  try {
    const wyUrl = 'https://music.163.com/api/search/get/web?csrf_token=&type=1&offset=0&total=true&limit=10&s=' + encodeURIComponent(kwd)
    const wr = await httpFetch(wyUrl, { headers: { 'User-Agent': UA, Referer: 'https://music.163.com/' } })
    const songs = (((wr.body || {}).result || {}).songs) || []
    for (const s of songs) {
      if (normSongName(s.name) !== nName) continue
      const art = ((s.artists || [])[0] || {}).name || ''
      if (nSinger && normSongName(art) && normSongName(art) !== nSinger && normSongName(art).indexOf(nSinger) < 0 && nSinger.indexOf(normSongName(art)) < 0) continue
      const dur = Math.round((s.duration || 0) / 1000)
      if (ivSec > 0 && dur > 0 && Math.abs(dur - ivSec) > 4) continue
      return await raceQuality('wy', String(s.id), ctx.quality, mi)
    }
  } catch (e) {}
  // QQ 搜索
  const txUrl = 'https://c.y.qq.com/soso/fcgi-bin/client_search_cp?ct=24&qqmusic_ver=1298&new_json=1&remoteplace=txt.yqq.song&searchid=1&t=0&aggr=1&cr=1&catZhida=1&lossless=0&flag_qc=0&p=1&n=10&w=' + encodeURIComponent(kwd) + '&format=json'
  const tr = await httpFetch(txUrl, { headers: { 'User-Agent': UA, Referer: 'https://y.qq.com/' } })
  const tlist = ((((tr.body || {}).data || {}).song || {}).list) || []
  for (const s of tlist) {
    if (normSongName(s.name) !== nName) continue
    const art = ((s.singer || [])[0] || {}).name || ''
    if (nSinger && normSongName(art) && normSongName(art) !== nSinger && normSongName(art).indexOf(nSinger) < 0 && nSinger.indexOf(normSongName(art)) < 0) continue
    const dur = s.interval || 0
    if (ivSec > 0 && dur > 0 && Math.abs(dur - ivSec) > 4) continue
    return await raceQuality('tx', String(s.mid), ctx.quality, mi)
  }
  throw new Error('跨平台无匹配')
}

// ==================== 竞速引擎 ====================
// 全部后端并行：谁先拿到地址且探活通过，谁胜出；全军覆没则抛聚合错误
function raceQuality(source, songmid, quality, musicInfo) {
  const names = (CONFIG.backends[source] || []).filter((n) => BACKENDS[source] && BACKENDS[source][n])
  if (!names.length) return Promise.reject(new Error('没有可用后端'))
  const ctx = { source, songmid, quality, musicInfo }
  const attempts = names.map((name) =>
    withTimeout(BACKENDS[source][name](ctx), CONFIG.backendTimeout + 2000, name)
      .then(async (url) => {
        if (!isHttpUrl(url)) throw new Error(name + ' 返回非地址')
        const ok = await probeUrl(url, musicInfo && (musicInfo.interval || musicInfo.duration), quality)
        if (!ok) throw new Error(name + ' 地址探活失败')
        return url
      })
      .catch((e) => { throw new Error(name + ': ' + (e && e.message ? e.message : String(e))) })
  )
  return Promise.any(attempts).catch((agg) => {
    const errs = (agg && agg.errors) ? agg.errors.map((e) => e.message).join(' | ') : String(agg)
    throw new Error('全部后端失败（' + quality + '）: ' + errs)
  })
}

async function musicUrl(source, musicInfo, quality) {
  const songmid = String((musicInfo && (musicInfo.songmid || musicInfo.id)) || '')
  if (!songmid) throw new Error('缺少歌曲ID')
  const chain = [quality]
  const startIdx = DEGRADE.indexOf(quality)
  if (startIdx >= 0) {
    for (let i = startIdx + 1; i < DEGRADE.length; i++) {
      if ((QUALITYS[source] || []).includes(DEGRADE[i])) chain.push(DEGRADE[i])
    }
  }
  let lastErr = null
  for (const q of chain) {
    try {
      return await raceQuality(source, songmid, q, musicInfo)
    } catch (e) {
      lastErr = e
    }
  }
  throw lastErr || new Error('解析失败')
}

// ==================== LX 注册 ====================
on(EVENT_NAMES.request, ({ action, source, info }) => {
  if (action === 'musicUrl') {
    return musicUrl(source, info.musicInfo, info.type)
  }
  return Promise.reject(new Error('不支持的操作: ' + action))
})

send(EVENT_NAMES.inited, {
  sources: {
    tx: { name: 'QQ音乐', type: 'music', actions: ['musicUrl'], qualitys: QUALITYS.tx },
    wy: { name: '网易云音乐', type: 'music', actions: ['musicUrl'], qualitys: QUALITYS.wy },
    kg: { name: '酷狗音乐', type: 'music', actions: ['musicUrl'], qualitys: QUALITYS.kg },
    kw: { name: '酷我音乐', type: 'music', actions: ['musicUrl'], qualitys: QUALITYS.kw },
    mg: { name: '咪咕音乐', type: 'music', actions: ['musicUrl'], qualitys: QUALITYS.mg },
  },
})
